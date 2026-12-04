// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title FootnoteLedger (v3)
/// @notice Publishers register a content root, a price per citation and a price per read, with a bond.
///         A paying agent records what its answers cited, either one answer at a time with a Merkle
///         proof per passage, or many citations at once as a batch whose contents it publishes. It may
///         also record the passages it was served (reads). The contract keeps a running tab per
///         (payer, source). The tab is settled off-contract through HSP; the payer reports the HSP
///         payment and the publisher confirms it after checking the transfer. A publisher can file a
///         public claim, backed by the payer's own signature over the answer id, that the answer used
///         passages without recording them; the payer accepts (the citations are recorded at the price
///         of the day the claim was filed) or refutes it. v3 adds a training licence (a price per passage
///         ingested for training, recorded like reads), the content root of every version, and an arbiter
///         a claimant can escalate a refuted or unanswered claim to, for a fee (design 005).
contract FootnoteLedger {
    struct Source {
        address owner; // who may change terms, confirm payments, file claims, retire and withdraw the bond
        address payTo; // where HSP payments must go
        uint64 pricePerCitation; // token base units (6 decimals for USDC)
        uint64 pricePerRead; // token base units per passage served; 0 means reads are free
        uint64 pricePerTrain; // token base units per passage ingested for training; 0 means not licensed for training
        uint32 passageCount;
        uint32 version; // bumped whenever the content root changes
        bool active;
        bool retired; // retired for good: cannot be reactivated, bond can be withdrawn after the delay
        uint64 bondUnlockAt; // set when retired
        uint128 bond; // native currency held for this source
        bytes32 contentRoot;
        string uri;
    }

    struct Tab {
        uint128 due; // recorded but not yet confirmed as paid (citations and reads)
        uint128 reported; // part of `due` with a payment report awaiting confirmation
        uint128 paid; // confirmed by the publisher
        uint64 citations; // lifetime citations: proven per answer, batched, and accepted claims
        uint64 batched; // part of `citations` recorded through batches (without on-chain proofs)
        uint64 reads; // lifetime passages paid for as reads (not part of `citations`)
        uint64 trained; // lifetime passages paid for as training ingestion (not part of `citations` or `reads`)
    }

    enum Status {
        None,
        Reported,
        Confirmed,
        Rejected
    }

    struct Settlement {
        address payer;
        bytes32 sourceId;
        uint128 amount;
        bytes32 hspPaymentId; // keccak256 of the HSP payment_request_id
        bytes32 settleTx; // hash of the on-chain transfer the gateway broadcast
        uint64 settleChainId;
        uint64 reportedAt;
        uint64 decidedAt;
        Status status;
    }

    /// A batch of citations recorded without on-chain proofs. The payer publishes the list at `uri`:
    /// every (answerId, index, textHash) with its content proof; the leaves give `root` (see batchLeafOf).
    struct Batch {
        address payer;
        bytes32 sourceId;
        bytes32 root;
        bytes32 contentRoot; // the source's content root when the batch was recorded
        uint32 count;
        uint64 price;
        uint32 version;
        uint64 at;
        string uri;
    }

    enum ClaimStatus {
        None,
        Open,
        Accepted,
        Refuted,
        Withdrawn,
        Escalated,
        Upheld,
        Dismissed,
        Expired,
        Mooted
    }

    struct Claim {
        bytes32 sourceId;
        address payer; // whose answer the claim is about
        address claimant; // the source owner or payTo that filed it
        bytes32 answerId;
        uint64 price; // price per citation when the claim was filed; acceptance charges this, a ruling at most this
        uint32 version; // content version the indexes refer to
        uint64 filedAt;
        uint64 decidedAt; // last change of status
        uint64 refutedAt;
        uint64 escalatedAt;
        uint64 ruledAt;
        ClaimStatus status;
        uint32[] indexes; // strictly ascending
        string evidenceUri;
        bytes32 evidenceHash; // hash of the evidence file at evidenceUri, committed at filing
        bytes32 rulingHash; // hash of the arbiter's published ruling record
        address escalator; // who paid the escalation fee
    }

    uint256 public constant BOND_DELAY = 7 days;
    uint256 public constant MAX_CLAIM_INDEXES = 16;
    /// secp256k1 n / 2: a signature with a larger s is the malleable twin of another one
    uint256 private constant HALF_N = 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;
    /// A refuted claim can be escalated within this time; an open claim the payer has not answered, after it.
    uint256 public constant ESCALATION_WINDOW = 7 days;
    /// An escalated claim not ruled within this time expires (the fee goes back to the escalator).
    uint256 public constant RULING_DEADLINE = 14 days;
    uint256 public constant MAX_REASON_BYTES = 280;
    /// Smallest bond, in native currency (wei), a source must deposit to register.
    uint256 public immutable minBond;
    /// Who rules escalated claims; zero means claims cannot be escalated.
    address public immutable arbiter;
    /// Native currency (wei) a claimant pays to escalate; returned unless the arbiter dismisses the claim.
    uint256 public immutable escalationFee;
    /// Seconds between escalation and the earliest ruling, so the payer has time to answer.
    uint256 public immutable rulingDelay;

    mapping(bytes32 => Source) private _sources;
    bytes32[] public sourceIds;

    mapping(address => mapping(bytes32 => Tab)) private _tabs;
    /// payer => answerId => sourceId => passage index => already counted. Keyed by payer, so a record
    /// under an answer id only ever concerns the recorder's own tab.
    mapping(address => mapping(bytes32 => mapping(bytes32 => mapping(uint32 => bool)))) private _cited;

    Settlement[] private _settlements;
    /// paymentKey(payer, sourceId, hspPaymentId) => already reported. Scoped to the payer and the
    /// source, so nobody else can use up a payment id by reporting it first.
    mapping(bytes32 => bool) public hspPaymentUsed;

    Batch[] private _batches;
    /// recordKey(payer, sourceId, batchRoot) => recorded; a retried transaction cannot charge twice.
    mapping(bytes32 => bool) public batchRootUsed;
    /// recordKey(payer, sourceId, receiptsRoot) => recorded.
    mapping(bytes32 => bool) public readsRootUsed;
    /// recordKey(payer, sourceId, receiptsRoot) => recorded as training ingestion.
    mapping(bytes32 => bool) public trainRootUsed;
    /// sourceId => version => content root of that version.
    mapping(bytes32 => mapping(uint32 => bytes32)) private _versionRoots;

    Claim[] private _claims;
    /// claimKey(payer, answerId, sourceId) => claimId + 1 of the open or escalated claim, 0 when none.
    mapping(bytes32 => uint256) private _openClaim;
    /// claimKey => a claim there was refuted, escalated, ruled, expired or mooted: no new claim can be filed.
    mapping(bytes32 => bool) public claimClosed;
    /// Escalation fees owed back, withdrawn with withdrawCredit.
    mapping(address => uint256) private _credit;

    event SourceRegistered(
        bytes32 indexed sourceId,
        address indexed owner,
        address payTo,
        uint64 pricePerCitation,
        uint64 pricePerRead,
        uint64 pricePerTrain,
        bytes32 contentRoot,
        uint32 passageCount,
        uint128 bond,
        string uri
    );
    event SourceUpdated(
        bytes32 indexed sourceId,
        address payTo,
        uint64 pricePerCitation,
        uint64 pricePerRead,
        uint64 pricePerTrain,
        bytes32 contentRoot,
        uint32 passageCount,
        uint32 version,
        bool active,
        string uri
    );
    event SourceRetired(bytes32 indexed sourceId, uint64 bondUnlockAt);
    event BondWithdrawn(bytes32 indexed sourceId, address indexed to, uint128 amount);
    event CitationsRecorded(
        bytes32 indexed answerId, address indexed payer, bytes32 indexed sourceId, uint32 version, uint32 count, uint128 amount, uint32[] indexes
    );
    event CitationBatchRecorded(
        uint256 indexed batchId, address indexed payer, bytes32 indexed sourceId, bytes32 root, uint32 count, uint128 amount, uint32 version, string uri
    );
    /// `uri` is where the payer publishes the receipt digests (and passages per receipt) this record covers.
    event ReadsRecorded(
        address indexed payer, bytes32 indexed sourceId, bytes32 receiptsRoot, uint32 passages, uint64 price, uint128 amount, uint32 version, string uri
    );
    /// Like ReadsRecorded, for passages ingested for training under usage-1 receipts.
    event TrainingRecorded(
        address indexed payer, bytes32 indexed sourceId, bytes32 receiptsRoot, uint32 passages, uint64 price, uint128 amount, uint32 version, string uri
    );
    event PaymentReported(
        uint256 indexed settlementId, address indexed payer, bytes32 indexed sourceId, uint128 amount, bytes32 hspPaymentId, bytes32 settleTx, uint64 settleChainId
    );
    event PaymentConfirmed(uint256 indexed settlementId, address indexed confirmedBy);
    event PaymentRejected(uint256 indexed settlementId, address indexed rejectedBy, string reason);
    event PaymentReinstated(uint256 indexed settlementId, address indexed reinstatedBy);
    event ClaimFiled(
        uint256 indexed claimId,
        bytes32 indexed sourceId,
        address indexed payer,
        bytes32 answerId,
        address claimant,
        uint64 price,
        uint32 version,
        uint32[] indexes,
        string evidenceUri,
        bytes32 evidenceHash
    );
    event ClaimAccepted(uint256 indexed claimId, bytes32 indexed sourceId, address indexed payer, bytes32 answerId, uint32 count, uint128 amount);
    event ClaimRefuted(uint256 indexed claimId, bytes32 indexed sourceId, address indexed payer, string reason);
    event ClaimWithdrawn(uint256 indexed claimId, bytes32 indexed sourceId, address indexed by);
    event ClaimEscalated(uint256 indexed claimId, bytes32 indexed sourceId, address indexed escalator, uint256 fee);
    /// `indexes` are the ones the arbiter upheld; `charged` how many of them were charged (the rest were recorded meanwhile).
    event ClaimRuled(
        uint256 indexed claimId, bytes32 indexed sourceId, address indexed payer, uint8 status, uint32[] indexes, uint32 charged, uint64 price, uint128 amount, bytes32 rulingHash, string reason
    );
    event ClaimExpired(uint256 indexed claimId, bytes32 indexed sourceId);
    event CreditWithdrawn(address indexed to, uint256 amount);

    error SourceExists();
    error UnknownSource();
    error NotSourceOwner();
    error Inactive();
    error BadInput();
    error BadProof(uint32 index);
    error AlreadyCited(uint32 index);
    error ExceedsDue();
    error PaymentIdUsed();
    error BadStatus();
    error TermsChanged();
    error BondTooSmall();
    error Retired();
    error NotRetired();
    error BondLocked();
    error NoBond();
    error BondTransferFailed();
    error AlreadyRecorded();
    error ReadsFree();
    error NotClaimPayer();
    error NotClaimant();
    error UnknownClaim();
    error UnknownBatch();
    error BadSignature();
    error ClaimOpen(uint256 claimId);
    error ClaimClosed();
    error TrainingFree();
    error NoArbiter();
    error NotArbiter();
    error BadFee();
    error TooEarly();
    error TooLate();
    error NoCredit();
    error CreditTransferFailed();

    constructor(uint256 minBond_, address arbiter_, uint256 escalationFee_, uint256 rulingDelay_) {
        minBond = minBond_;
        arbiter = arbiter_;
        escalationFee = escalationFee_;
        rulingDelay = rulingDelay_;
    }

    // ---------------------------------------------------------------- sources

    /// @notice Registers a source. The bond (msg.value, at least `minBond`) is held until the source is
    ///         retired and BOND_DELAY has passed.
    function registerSource(
        bytes32 sourceId,
        address payTo,
        uint64 pricePerCitation,
        uint64 pricePerRead,
        uint64 pricePerTrain,
        bytes32 contentRoot,
        uint32 passageCount,
        string calldata uri
    ) external payable {
        if (_sources[sourceId].owner != address(0)) revert SourceExists();
        if (payTo == address(0) || contentRoot == bytes32(0) || passageCount == 0) revert BadInput();
        if (msg.value < minBond || msg.value > type(uint128).max) revert BondTooSmall();
        Source storage s = _sources[sourceId];
        s.owner = msg.sender;
        s.payTo = payTo;
        s.pricePerCitation = pricePerCitation;
        s.pricePerRead = pricePerRead;
        s.pricePerTrain = pricePerTrain;
        s.passageCount = passageCount;
        s.version = 1;
        s.active = true;
        s.bond = uint128(msg.value);
        s.contentRoot = contentRoot;
        s.uri = uri;
        _versionRoots[sourceId][1] = contentRoot;
        sourceIds.push(sourceId);
        emit SourceRegistered(sourceId, msg.sender, payTo, pricePerCitation, pricePerRead, pricePerTrain, contentRoot, passageCount, uint128(msg.value), uri);
    }

    function updateSource(
        bytes32 sourceId,
        address payTo,
        uint64 pricePerCitation,
        uint64 pricePerRead,
        uint64 pricePerTrain,
        bytes32 contentRoot,
        uint32 passageCount,
        bool active,
        string calldata uri
    ) external {
        Source storage s = _ownedSource(sourceId);
        if (s.retired) revert Retired();
        if (payTo == address(0) || contentRoot == bytes32(0) || passageCount == 0) revert BadInput();
        if (contentRoot != s.contentRoot) {
            s.version += 1;
            _versionRoots[sourceId][s.version] = contentRoot;
        }
        s.payTo = payTo;
        s.pricePerCitation = pricePerCitation;
        s.pricePerRead = pricePerRead;
        s.pricePerTrain = pricePerTrain;
        s.contentRoot = contentRoot;
        s.passageCount = passageCount;
        s.active = active;
        s.uri = uri;
        emit SourceUpdated(sourceId, payTo, pricePerCitation, pricePerRead, pricePerTrain, contentRoot, passageCount, s.version, active, uri);
    }

    /// @notice Takes a source out for good. Nothing new can be recorded against it; tabs already owed can
    ///         still be reported, confirmed and claimed. The bond unlocks after BOND_DELAY.
    function retireSource(bytes32 sourceId) external {
        Source storage s = _ownedSource(sourceId);
        if (s.retired) revert Retired();
        s.retired = true;
        s.active = false;
        s.bondUnlockAt = uint64(block.timestamp + BOND_DELAY);
        emit SourceRetired(sourceId, s.bondUnlockAt);
    }

    /// @notice Pays the bond back to the owner, once, after the source was retired and the delay passed.
    function withdrawBond(bytes32 sourceId) external {
        Source storage s = _ownedSource(sourceId);
        if (!s.retired) revert NotRetired();
        if (block.timestamp < s.bondUnlockAt) revert BondLocked();
        uint128 amount = s.bond;
        if (amount == 0) revert NoBond();
        s.bond = 0;
        (bool ok,) = payable(msg.sender).call{value: amount}("");
        if (!ok) revert BondTransferFailed();
        emit BondWithdrawn(sourceId, msg.sender, amount);
    }

    function _ownedSource(bytes32 sourceId) private view returns (Source storage s) {
        s = _sources[sourceId];
        if (s.owner == address(0)) revert UnknownSource();
        if (s.owner != msg.sender) revert NotSourceOwner();
    }

    /// Source that exists, is active, and still has the price and version the payer saw.
    function _activeAt(bytes32 sourceId, uint64 expectedPrice, uint32 expectedVersion) private view returns (Source storage s) {
        s = _sources[sourceId];
        if (s.owner == address(0)) revert UnknownSource();
        if (!s.active) revert Inactive();
        // the publisher cannot raise the price between the payer reading it and this transaction
        if (s.pricePerCitation != expectedPrice || s.version != expectedVersion) revert TermsChanged();
    }

    // -------------------------------------------------------------- citations

    struct Citation {
        uint32 index; // passage index inside the source
        bytes32 textHash; // keccak256 of the canonical passage text
        bytes32[] proof; // Merkle proof for leafOf(sourceId, index, textHash)
    }

    /// @notice Record the passages of `sourceId` that answer `answerId` cited.
    ///         Only passages proven against the registered content root are counted.
    /// @param expectedPrice   the price per citation the payer saw; a different price reverts
    /// @param expectedVersion the content version the payer saw; a different version reverts
    function recordCitations(bytes32 answerId, bytes32 sourceId, Citation[] calldata cites, uint64 expectedPrice, uint32 expectedVersion)
        external
        returns (uint128 amount)
    {
        Source storage s = _activeAt(sourceId, expectedPrice, expectedVersion);
        if (cites.length == 0) revert BadInput();
        uint32[] memory indexes = _proveAndMark(answerId, sourceId, s.contentRoot, s.passageCount, cites);
        amount = uint128(indexes.length) * uint128(s.pricePerCitation);
        Tab storage t = _tabs[msg.sender][sourceId];
        t.due += amount;
        t.citations += uint64(indexes.length);
        emit CitationsRecorded(answerId, msg.sender, sourceId, s.version, uint32(indexes.length), amount, indexes);
    }

    function _proveAndMark(bytes32 answerId, bytes32 sourceId, bytes32 root, uint32 passageCount, Citation[] calldata cites)
        private
        returns (uint32[] memory indexes)
    {
        mapping(uint32 => bool) storage seen = _cited[msg.sender][answerId][sourceId];
        indexes = new uint32[](cites.length);
        for (uint256 i = 0; i < cites.length; i++) {
            uint32 idx = cites[i].index;
            if (idx >= passageCount) revert BadProof(idx);
            if (seen[idx]) revert AlreadyCited(idx);
            if (!_verify(cites[i].proof, root, leafOf(sourceId, idx, cites[i].textHash))) revert BadProof(idx);
            seen[idx] = true;
            indexes[i] = idx;
        }
    }

    /// @notice Record `count` citations at once without on-chain proofs. The payer publishes the batch
    ///         at `uri`; each leaf is batchLeafOf(payer, answerId, sourceId, index, textHash) and the
    ///         sorted-pair Merkle root of the leaves is `batchRoot`. A record only adds to the caller's
    ///         own tab. The same root cannot be recorded twice by the same payer for the same source.
    function recordCitationBatch(bytes32 sourceId, bytes32 batchRoot, uint32 count, uint64 expectedPrice, uint32 expectedVersion, string calldata uri)
        external
        returns (uint256 batchId)
    {
        Source storage s = _activeAt(sourceId, expectedPrice, expectedVersion);
        if (count == 0 || batchRoot == bytes32(0)) revert BadInput();
        bytes32 key = recordKey(msg.sender, sourceId, batchRoot);
        if (batchRootUsed[key]) revert AlreadyRecorded();
        batchRootUsed[key] = true;
        uint128 amount = uint128(count) * uint128(s.pricePerCitation);
        Tab storage t = _tabs[msg.sender][sourceId];
        t.due += amount;
        t.citations += count;
        t.batched += count;
        batchId = _batches.length;
        Batch storage b = _batches.push();
        b.payer = msg.sender;
        b.sourceId = sourceId;
        b.root = batchRoot;
        b.contentRoot = s.contentRoot;
        b.count = count;
        b.price = s.pricePerCitation;
        b.version = s.version;
        b.at = uint64(block.timestamp);
        b.uri = uri;
        emit CitationBatchRecorded(batchId, msg.sender, sourceId, batchRoot, count, amount, s.version, uri);
    }

    // ------------------------------------------------------------------ reads

    /// @notice Pay for `passages` passages served under the receipts listed at `uri`. Each listed receipt
    ///         gives a leaf readLeafOf(digest, passages served under it); `receiptsRoot` is their sorted-pair
    ///         Merkle root. The publisher, which keeps every receipt, recomputes the root.
    function recordReads(bytes32 sourceId, bytes32 receiptsRoot, uint32 passages, uint64 expectedReadPrice, uint32 expectedVersion, string calldata uri)
        external
        returns (uint128 amount)
    {
        Source storage s = _sources[sourceId];
        amount = _recordReceipts(s, sourceId, receiptsRoot, passages, expectedReadPrice, expectedVersion, s.pricePerRead, false);
        _tabs[msg.sender][sourceId].reads += passages;
        emit ReadsRecorded(msg.sender, sourceId, receiptsRoot, passages, s.pricePerRead, amount, s.version, uri);
    }

    /// @notice Pay for `passages` passages ingested for training under the usage-1 receipts listed at `uri`
    ///         (same leaf and root rules as recordReads). Proves which passages a key ingested under which
    ///         terms, and that it paid for them; it does not prove what a model learned.
    function recordTraining(bytes32 sourceId, bytes32 receiptsRoot, uint32 passages, uint64 expectedTrainPrice, uint32 expectedVersion, string calldata uri)
        external
        returns (uint128 amount)
    {
        Source storage s = _sources[sourceId];
        amount = _recordReceipts(s, sourceId, receiptsRoot, passages, expectedTrainPrice, expectedVersion, s.pricePerTrain, true);
        _tabs[msg.sender][sourceId].trained += passages;
        emit TrainingRecorded(msg.sender, sourceId, receiptsRoot, passages, s.pricePerTrain, amount, s.version, uri);
    }

    /// Shared by reads and training: terms as seen, a priced usage, a root not used before for either usage.
    function _recordReceipts(
        Source storage s,
        bytes32 sourceId,
        bytes32 receiptsRoot,
        uint32 passages,
        uint64 expectedPrice,
        uint32 expectedVersion,
        uint64 price,
        bool training
    ) private returns (uint128 amount) {
        if (s.owner == address(0)) revert UnknownSource();
        if (!s.active) revert Inactive();
        if (price != expectedPrice || s.version != expectedVersion) revert TermsChanged();
        if (price == 0) {
            if (training) revert TrainingFree();
            revert ReadsFree();
        }
        if (passages == 0 || receiptsRoot == bytes32(0)) revert BadInput();
        bytes32 key = recordKey(msg.sender, sourceId, receiptsRoot);
        // a root paid for as reads cannot be paid for again as training, nor the other way round
        if (readsRootUsed[key] || trainRootUsed[key]) revert AlreadyRecorded();
        if (training) trainRootUsed[key] = true;
        else readsRootUsed[key] = true;
        amount = uint128(passages) * uint128(price);
        _tabs[msg.sender][sourceId].due += amount;
    }

    // ------------------------------------------------------------- settlement

    /// @notice Payer reports an HSP payment covering part or all of its tab.
    function reportPayment(bytes32 sourceId, uint128 amount, bytes32 hspPaymentId, bytes32 settleTx, uint64 settleChainId)
        external
        returns (uint256 settlementId)
    {
        if (_sources[sourceId].owner == address(0)) revert UnknownSource();
        Tab storage t = _tabs[msg.sender][sourceId];
        if (amount == 0 || amount > t.due - t.reported) revert ExceedsDue();
        if (hspPaymentId == bytes32(0)) revert BadInput();
        bytes32 key = paymentKey(msg.sender, sourceId, hspPaymentId);
        if (hspPaymentUsed[key]) revert PaymentIdUsed();
        hspPaymentUsed[key] = true;
        t.reported += amount;
        settlementId = _settlements.length;
        _settlements.push(
            Settlement({
                payer: msg.sender,
                sourceId: sourceId,
                amount: amount,
                hspPaymentId: hspPaymentId,
                settleTx: settleTx,
                settleChainId: settleChainId,
                reportedAt: uint64(block.timestamp),
                decidedAt: 0,
                status: Status.Reported
            })
        );
        emit PaymentReported(settlementId, msg.sender, sourceId, amount, hspPaymentId, settleTx, settleChainId);
    }

    /// @notice Publisher confirms after checking the payment with the HSP gateway.
    function confirmPayment(uint256 settlementId) external {
        Settlement storage st = _settlements[settlementId];
        if (st.status != Status.Reported) revert BadStatus();
        Source storage s = _sources[st.sourceId];
        if (msg.sender != s.owner && msg.sender != s.payTo) revert NotSourceOwner();
        st.status = Status.Confirmed;
        st.decidedAt = uint64(block.timestamp);
        Tab storage t = _tabs[st.payer][st.sourceId];
        t.reported -= st.amount;
        t.due -= st.amount;
        t.paid += st.amount;
        emit PaymentConfirmed(settlementId, msg.sender);
    }

    /// @notice Publisher rejects a report it could not match to a real payment.
    function rejectPayment(uint256 settlementId, string calldata reason) external {
        Settlement storage st = _settlements[settlementId];
        if (st.status != Status.Reported) revert BadStatus();
        Source storage s = _sources[st.sourceId];
        if (msg.sender != s.owner && msg.sender != s.payTo) revert NotSourceOwner();
        st.status = Status.Rejected;
        st.decidedAt = uint64(block.timestamp);
        _tabs[st.payer][st.sourceId].reported -= st.amount;
        emit PaymentRejected(settlementId, msg.sender, reason);
    }

    /// @notice Publisher takes back a rejection it got wrong (the payment did arrive).
    ///         Rejection lowered `reported` and left the amount owed; this moves it to paid.
    function reinstatePayment(uint256 settlementId) external {
        Settlement storage st = _settlements[settlementId];
        if (st.status != Status.Rejected) revert BadStatus();
        Source storage s = _sources[st.sourceId];
        if (msg.sender != s.owner && msg.sender != s.payTo) revert NotSourceOwner();
        Tab storage t = _tabs[st.payer][st.sourceId];
        if (st.amount > t.due - t.reported) revert ExceedsDue();
        st.status = Status.Confirmed;
        st.decidedAt = uint64(block.timestamp);
        t.due -= st.amount;
        t.paid += st.amount;
        emit PaymentReinstated(settlementId, msg.sender);
    }

    // ----------------------------------------------------------------- claims

    /// @notice The source owner or payTo states publicly that `payer`'s answer `answerId` used these
    ///         passages (1 to 16, strictly ascending, current content version) without recording them.
    ///         `payerSig` is the payer's EIP-191 personal_sign over the 32-byte answer id, which the
    ///         payer publishes with every answer: a claim can only name an answer the payer really gave.
    ///         `evidenceHash` commits to the evidence file at `evidenceUri`. One open claim per (payer,
    ///         answer, source); once a claim there was refuted, escalated, ruled, expired or mooted, no new
    ///         claim can be filed for that triple (a withdrawn one does not close it).
    function fileClaim(
        bytes32 sourceId,
        address payer,
        bytes32 answerId,
        uint32[] calldata indexes,
        string calldata evidenceUri,
        bytes32 evidenceHash,
        bytes calldata payerSig
    ) external returns (uint256 claimId) {
        _checkFiling(sourceId, payer, answerId, indexes, payerSig);
        claimId = _storeClaim(sourceId, payer, answerId, indexes, evidenceUri, evidenceHash);
        _emitFiled(claimId);
    }

    function _checkFiling(bytes32 sourceId, address payer, bytes32 answerId, uint32[] calldata indexes, bytes calldata payerSig) private view {
        Source storage s = _sources[sourceId];
        if (s.owner == address(0)) revert UnknownSource();
        if (!s.active) revert Inactive();
        if (msg.sender != s.owner && msg.sender != s.payTo) revert NotSourceOwner();
        if (payer == address(0)) revert BadInput();
        if (answerSigner(answerId, payerSig) != payer) revert BadSignature();
        bytes32 key = claimKey(payer, answerId, sourceId);
        if (claimClosed[key]) revert ClaimClosed();
        uint256 open = _openClaim[key];
        if (open != 0) revert ClaimOpen(open - 1);
        _checkClaimIndexes(_cited[payer][answerId][sourceId], indexes, s.passageCount);
    }

    function _storeClaim(bytes32 sourceId, address payer, bytes32 answerId, uint32[] calldata indexes, string calldata evidenceUri, bytes32 evidenceHash)
        private
        returns (uint256 claimId)
    {
        Source storage s = _sources[sourceId];
        claimId = _claims.length;
        _openClaim[claimKey(payer, answerId, sourceId)] = claimId + 1;
        Claim storage c = _claims.push();
        c.sourceId = sourceId;
        c.payer = payer;
        c.claimant = msg.sender;
        c.answerId = answerId;
        c.price = s.pricePerCitation;
        c.version = s.version;
        c.filedAt = uint64(block.timestamp);
        c.decidedAt = uint64(block.timestamp);
        c.status = ClaimStatus.Open;
        c.indexes = indexes;
        c.evidenceUri = evidenceUri;
        c.evidenceHash = evidenceHash;
    }

    function _emitFiled(uint256 claimId) private {
        Claim storage c = _claims[claimId];
        emit ClaimFiled(claimId, c.sourceId, c.payer, c.answerId, c.claimant, c.price, c.version, c.indexes, c.evidenceUri, c.evidenceHash);
    }

    function _checkClaimIndexes(mapping(uint32 => bool) storage seen, uint32[] calldata indexes, uint32 passageCount) private view {
        if (indexes.length == 0 || indexes.length > MAX_CLAIM_INDEXES) revert BadInput();
        for (uint256 i = 0; i < indexes.length; i++) {
            uint32 idx = indexes[i];
            if (idx >= passageCount || (i > 0 && idx <= indexes[i - 1])) revert BadInput(); // in range, strictly ascending
            if (seen[idx]) revert AlreadyCited(idx);
        }
    }

    /// @notice The named payer accepts an open or escalated claim: the claimed passages are recorded as
    ///         citations of that answer at the price stored when the claim was filed. Works even if the
    ///         source was retired or its terms changed since. Reverts if any passage was recorded for that
    ///         answer in the meantime. Accepting an escalated claim credits the fee back to the escalator.
    function acceptClaim(uint256 claimId) external returns (uint128 amount) {
        Claim storage c = _claim(claimId);
        if (msg.sender != c.payer) revert NotClaimPayer();
        ClaimStatus was = c.status;
        if (was != ClaimStatus.Open && was != ClaimStatus.Escalated) revert BadStatus();
        mapping(uint32 => bool) storage seen = _cited[c.payer][c.answerId][c.sourceId];
        uint32[] memory indexes = c.indexes;
        for (uint256 i = 0; i < indexes.length; i++) {
            if (seen[indexes[i]]) revert AlreadyCited(indexes[i]);
            seen[indexes[i]] = true;
        }
        amount = _charge(c, indexes, uint32(indexes.length), c.price);
        if (was == ClaimStatus.Escalated) _credit[c.escalator] += escalationFee;
        _setStatus(c, ClaimStatus.Accepted);
        delete _openClaim[claimKey(c.payer, c.answerId, c.sourceId)];
        emit ClaimAccepted(claimId, c.sourceId, c.payer, c.answerId, uint32(indexes.length), amount);
    }

    /// @notice The named payer refutes an open claim, with a reason of at most 280 bytes. The triple is
    ///         closed for new claims; the claimant may escalate within ESCALATION_WINDOW.
    function refuteClaim(uint256 claimId, string calldata reason) external {
        Claim storage c = _claim(claimId);
        if (msg.sender != c.payer) revert NotClaimPayer();
        if (c.status != ClaimStatus.Open) revert BadStatus();
        if (bytes(reason).length > MAX_REASON_BYTES) revert BadInput();
        c.refutedAt = uint64(block.timestamp);
        _setStatus(c, ClaimStatus.Refuted);
        bytes32 key = claimKey(c.payer, c.answerId, c.sourceId);
        delete _openClaim[key];
        claimClosed[key] = true;
        emit ClaimRefuted(claimId, c.sourceId, c.payer, reason);
    }

    /// @notice The claimant, or the source's current owner or payTo, takes an open claim back. The triple
    ///         stays open for a new claim.
    function withdrawClaim(uint256 claimId) external {
        Claim storage c = _claim(claimId);
        if (!_isClaimSide(c, msg.sender)) revert NotClaimant();
        if (c.status != ClaimStatus.Open) revert BadStatus();
        _setStatus(c, ClaimStatus.Withdrawn);
        delete _openClaim[claimKey(c.payer, c.answerId, c.sourceId)];
        emit ClaimWithdrawn(claimId, c.sourceId, msg.sender);
    }

    /// @notice The claimant (or the source's current owner or payTo) asks the arbiter to rule, paying
    ///         exactly `escalationFee`: a refuted claim within ESCALATION_WINDOW of the refutation, or an
    ///         open claim the payer has not answered for ESCALATION_WINDOW since it was filed.
    function escalateClaim(uint256 claimId) external payable {
        if (arbiter == address(0)) revert NoArbiter();
        if (msg.value != escalationFee) revert BadFee();
        Claim storage c = _claim(claimId);
        if (!_isClaimSide(c, msg.sender)) revert NotClaimant();
        if (c.status == ClaimStatus.Refuted) {
            if (block.timestamp > uint256(c.refutedAt) + ESCALATION_WINDOW) revert TooLate();
        } else if (c.status == ClaimStatus.Open) {
            if (block.timestamp < uint256(c.filedAt) + ESCALATION_WINDOW) revert TooEarly();
        } else {
            revert BadStatus();
        }
        c.escalator = msg.sender;
        c.escalatedAt = uint64(block.timestamp);
        _setStatus(c, ClaimStatus.Escalated);
        bytes32 key = claimKey(c.payer, c.answerId, c.sourceId);
        _openClaim[key] = claimId + 1;
        claimClosed[key] = true;
        emit ClaimEscalated(claimId, c.sourceId, msg.sender, msg.value);
    }

    /// @notice The arbiter rules an escalated claim, no earlier than `rulingDelay` after escalation and
    ///         before RULING_DEADLINE. `indexes` is a strictly ascending subset of the claim's; `price` at
    ///         most the claim's stored price. Each upheld index the payer has not recorded for that answer in
    ///         the meantime is recorded and charged at `price`.
    ///         None upheld: Dismissed, the fee goes to the payer. Some charged: Upheld. Upheld but all
    ///         recorded meanwhile: Mooted. In both the fee goes back to the escalator.
    function ruleClaim(uint256 claimId, uint32[] calldata indexes, uint64 price, bytes32 rulingHash, string calldata reason) external {
        if (msg.sender != arbiter || arbiter == address(0)) revert NotArbiter();
        Claim storage c = _claim(claimId);
        if (c.status != ClaimStatus.Escalated) revert BadStatus();
        if (block.timestamp < uint256(c.escalatedAt) + rulingDelay) revert TooEarly();
        if (block.timestamp >= uint256(c.escalatedAt) + RULING_DEADLINE) revert TooLate();
        if (price > c.price || bytes(reason).length > MAX_REASON_BYTES) revert BadInput();
        uint32[] memory charged = _upheld(c, indexes);
        ClaimStatus outcome;
        uint128 amount;
        if (indexes.length == 0) {
            outcome = ClaimStatus.Dismissed;
            _credit[c.payer] += escalationFee;
        } else {
            outcome = charged.length == 0 ? ClaimStatus.Mooted : ClaimStatus.Upheld;
            _credit[c.escalator] += escalationFee;
            if (charged.length != 0) amount = _charge(c, charged, uint32(charged.length), price);
        }
        c.ruledAt = uint64(block.timestamp);
        c.rulingHash = rulingHash;
        _setStatus(c, outcome);
        delete _openClaim[claimKey(c.payer, c.answerId, c.sourceId)];
        emit ClaimRuled(claimId, c.sourceId, c.payer, uint8(outcome), indexes, uint32(charged.length), price, amount, rulingHash, reason);
    }

    /// Checks that `indexes` is a strictly ascending subset of the claim's, marks the ones not yet cited
    /// for (payer, answer, source) and returns them.
    function _upheld(Claim storage c, uint32[] calldata indexes) private returns (uint32[] memory charged) {
        uint32[] storage all = c.indexes;
        mapping(uint32 => bool) storage seen = _cited[c.payer][c.answerId][c.sourceId];
        charged = new uint32[](indexes.length);
        uint256 n;
        uint256 j;
        for (uint256 i = 0; i < indexes.length; i++) {
            uint32 idx = indexes[i];
            if (i > 0 && idx <= indexes[i - 1]) revert BadInput();
            while (j < all.length && all[j] < idx) j++;
            if (j == all.length || all[j] != idx) revert BadInput(); // not one of the claimed indexes
            if (!seen[idx]) {
                seen[idx] = true;
                charged[n++] = idx;
            }
        }
        assembly {
            mstore(charged, n)
        }
    }

    /// @notice Anyone may close an escalation the arbiter did not rule within RULING_DEADLINE; the fee is
    ///         credited back to the escalator. Final.
    function expireEscalation(uint256 claimId) external {
        Claim storage c = _claim(claimId);
        if (c.status != ClaimStatus.Escalated) revert BadStatus();
        if (block.timestamp < uint256(c.escalatedAt) + RULING_DEADLINE) revert TooEarly();
        _credit[c.escalator] += escalationFee;
        _setStatus(c, ClaimStatus.Expired);
        delete _openClaim[claimKey(c.payer, c.answerId, c.sourceId)];
        emit ClaimExpired(claimId, c.sourceId);
    }

    /// @notice Pays out what escalations credited to the caller.
    function withdrawCredit() external {
        uint256 amount = _credit[msg.sender];
        if (amount == 0) revert NoCredit();
        _credit[msg.sender] = 0;
        (bool ok,) = payable(msg.sender).call{value: amount}("");
        if (!ok) revert CreditTransferFailed();
        emit CreditWithdrawn(msg.sender, amount);
    }

    function creditOf(address who) external view returns (uint256) {
        return _credit[who];
    }

    /// Adds `count` citations at `price` to the payer's tab for the claim's source and emits CitationsRecorded.
    function _charge(Claim storage c, uint32[] memory indexes, uint32 count, uint64 price) private returns (uint128 amount) {
        amount = uint128(count) * uint128(price);
        Tab storage t = _tabs[c.payer][c.sourceId];
        t.due += amount;
        t.citations += count;
        emit CitationsRecorded(c.answerId, c.payer, c.sourceId, c.version, count, amount, indexes);
    }

    function _isClaimSide(Claim storage c, address who) private view returns (bool) {
        Source storage s = _sources[c.sourceId];
        return who == c.claimant || who == s.owner || who == s.payTo;
    }

    function _setStatus(Claim storage c, ClaimStatus status) private {
        c.status = status;
        c.decidedAt = uint64(block.timestamp);
    }

    function _claim(uint256 claimId) private view returns (Claim storage) {
        if (claimId >= _claims.length) revert UnknownClaim();
        return _claims[claimId];
    }

    /// @notice Who signed `answerId` with EIP-191 personal_sign (65-byte r,s,v). address(0) for a
    ///         malformed signature, a high s (the malleable twin) or a v other than 27 or 28.
    function answerSigner(bytes32 answerId, bytes calldata sig) public pure returns (address) {
        if (sig.length != 65) return address(0);
        bytes32 r = bytes32(sig[0:32]);
        bytes32 sv = bytes32(sig[32:64]);
        uint8 v = uint8(sig[64]);
        if (uint256(sv) > HALF_N || (v != 27 && v != 28)) return address(0);
        return ecrecover(keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", answerId)), v, r, sv);
    }

    /// @notice Key of the at-most-one open claim per (payer, answer, source).
    function claimKey(address payer, bytes32 answerId, bytes32 sourceId) public pure returns (bytes32) {
        return keccak256(abi.encode(payer, answerId, sourceId));
    }

    /// @notice The open or escalated claim for (payer, answer, source), if any.
    function openClaimOf(address payer, bytes32 answerId, bytes32 sourceId) external view returns (bool open, uint256 claimId) {
        uint256 v = _openClaim[claimKey(payer, answerId, sourceId)];
        return (v != 0, v == 0 ? 0 : v - 1);
    }

    // ------------------------------------------------------------------ views

    /// @notice Key under which a reported HSP payment id is remembered.
    function paymentKey(address payer, bytes32 sourceId, bytes32 hspPaymentId) public pure returns (bytes32) {
        return keccak256(abi.encode(payer, sourceId, hspPaymentId));
    }

    /// @notice Key under which a recorded batch root or receipts root is remembered.
    function recordKey(address payer, bytes32 sourceId, bytes32 root) public pure returns (bytes32) {
        return keccak256(abi.encode(payer, sourceId, root));
    }

    function isCited(address payer, bytes32 answerId, bytes32 sourceId, uint32 index) external view returns (bool) {
        return _cited[payer][answerId][sourceId][index];
    }

    /// @notice The content root `sourceId` had at `version` (zero for a version that never existed).
    function versionRoot(bytes32 sourceId, uint32 version) external view returns (bytes32) {
        return _versionRoots[sourceId][version];
    }

    function getSource(bytes32 sourceId) external view returns (Source memory) {
        return _sources[sourceId];
    }

    function sourceCount() external view returns (uint256) {
        return sourceIds.length;
    }

    function tabOf(address payer, bytes32 sourceId) external view returns (Tab memory) {
        return _tabs[payer][sourceId];
    }

    function getSettlement(uint256 settlementId) external view returns (Settlement memory) {
        return _settlements[settlementId];
    }

    function settlementCount() external view returns (uint256) {
        return _settlements.length;
    }

    function getBatch(uint256 batchId) external view returns (Batch memory) {
        if (batchId >= _batches.length) revert UnknownBatch();
        return _batches[batchId];
    }

    function batchCount() external view returns (uint256) {
        return _batches.length;
    }

    function getClaim(uint256 claimId) external view returns (Claim memory) {
        return _claim(claimId);
    }

    function claimCount() external view returns (uint256) {
        return _claims.length;
    }

    /// @notice Double-hashed leaf, so a leaf can never be mistaken for an inner node.
    function leafOf(bytes32 sourceId, uint32 index, bytes32 textHash) public pure returns (bytes32) {
        return keccak256(bytes.concat(keccak256(abi.encode(sourceId, index, textHash))));
    }

    /// @notice Leaf of one paid-for receipt under a receiptsRoot (the root itself is built off-chain).
    function readLeafOf(bytes32 receiptDigest, uint32 passages) public pure returns (bytes32) {
        return keccak256(bytes.concat(keccak256(abi.encode(receiptDigest, passages))));
    }

    /// @notice Leaf of one citation inside a batch.
    function batchLeafOf(address payer, bytes32 answerId, bytes32 sourceId, uint32 index, bytes32 textHash) public pure returns (bytes32) {
        return keccak256(bytes.concat(keccak256(abi.encode(payer, answerId, sourceId, index, textHash))));
    }

    function verifyPassage(bytes32 sourceId, uint32 index, bytes32 textHash, bytes32[] calldata proof) external view returns (bool) {
        Source storage s = _sources[sourceId];
        if (s.owner == address(0) || index >= s.passageCount) return false;
        return _verify(proof, s.contentRoot, leafOf(sourceId, index, textHash));
    }

    /// @notice Whether a citation is in a recorded batch: its leaf proves against the batch root.
    ///         Whether the passage itself is real is a separate check, with verifyPassage.
    function verifyBatchCitation(uint256 batchId, bytes32 answerId, uint32 index, bytes32 textHash, bytes32[] calldata proof) external view returns (bool) {
        if (batchId >= _batches.length) return false;
        Batch storage b = _batches[batchId];
        return _verify(proof, b.root, batchLeafOf(b.payer, answerId, b.sourceId, index, textHash));
    }

    /// @dev Sorted-pair Merkle proof (same convention as OpenZeppelin MerkleProof).
    function _verify(bytes32[] calldata proof, bytes32 root, bytes32 leaf) private pure returns (bool) {
        bytes32 h = leaf;
        for (uint256 i = 0; i < proof.length; i++) {
            bytes32 p = proof[i];
            h = h < p ? keccak256(abi.encode(h, p)) : keccak256(abi.encode(p, h));
        }
        return h == root;
    }
}
