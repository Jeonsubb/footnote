// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title FootnoteLedger
/// @notice Publishers register a content root and a price per citation.
///         A paying agent records the passages its answer actually cited, each with a
///         Merkle proof against the registered root. The contract counts only proven
///         citations and keeps a running tab per (payer, source). The tab is settled
///         off-contract through HSP; the payer reports the HSP payment and the
///         publisher confirms it after checking the gateway.
contract FootnoteLedger {
    struct Source {
        address owner; // who may change terms and confirm payments
        address payTo; // where HSP payments must go
        uint64 pricePerCitation; // token base units (6 decimals for USDC)
        uint32 passageCount;
        uint32 version; // bumped whenever the content root changes
        bool active;
        bytes32 contentRoot;
        string uri;
    }

    struct Tab {
        uint128 due; // recorded but not yet confirmed as paid
        uint128 reported; // part of `due` with a payment report awaiting confirmation
        uint128 paid; // confirmed by the publisher
        uint64 citations; // lifetime proven citations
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

    mapping(bytes32 => Source) private _sources;
    bytes32[] public sourceIds;

    mapping(address => mapping(bytes32 => Tab)) private _tabs;
    /// answerId => sourceId => passage index => already counted
    mapping(bytes32 => mapping(bytes32 => mapping(uint32 => bool))) public cited;
    mapping(bytes32 => address) public answerPayer;

    Settlement[] private _settlements;
    /// paymentKey(payer, sourceId, hspPaymentId) => already reported. Scoped to the payer and the
    /// source, so nobody else can use up a payment id by reporting it first.
    mapping(bytes32 => bool) public hspPaymentUsed;

    event SourceRegistered(
        bytes32 indexed sourceId, address indexed owner, address payTo, uint64 pricePerCitation, bytes32 contentRoot, uint32 passageCount, string uri
    );
    event SourceUpdated(
        bytes32 indexed sourceId, address payTo, uint64 pricePerCitation, bytes32 contentRoot, uint32 passageCount, uint32 version, bool active, string uri
    );
    event CitationsRecorded(
        bytes32 indexed answerId, address indexed payer, bytes32 indexed sourceId, uint32 version, uint32 count, uint128 amount, uint32[] indexes
    );
    event PaymentReported(
        uint256 indexed settlementId, address indexed payer, bytes32 indexed sourceId, uint128 amount, bytes32 hspPaymentId, bytes32 settleTx, uint64 settleChainId
    );
    event PaymentConfirmed(uint256 indexed settlementId, address indexed confirmedBy);
    event PaymentRejected(uint256 indexed settlementId, address indexed rejectedBy, string reason);
    event PaymentReinstated(uint256 indexed settlementId, address indexed reinstatedBy);

    error SourceExists();
    error UnknownSource();
    error NotSourceOwner();
    error Inactive();
    error BadInput();
    error BadProof(uint32 index);
    error AlreadyCited(uint32 index);
    error NotAnswerPayer();
    error ExceedsDue();
    error PaymentIdUsed();
    error BadStatus();
    error TermsChanged();

    // ---------------------------------------------------------------- sources

    function registerSource(
        bytes32 sourceId,
        address payTo,
        uint64 pricePerCitation,
        bytes32 contentRoot,
        uint32 passageCount,
        string calldata uri
    ) external {
        if (_sources[sourceId].owner != address(0)) revert SourceExists();
        if (payTo == address(0) || contentRoot == bytes32(0) || passageCount == 0) revert BadInput();
        _sources[sourceId] = Source({
            owner: msg.sender,
            payTo: payTo,
            pricePerCitation: pricePerCitation,
            passageCount: passageCount,
            version: 1,
            active: true,
            contentRoot: contentRoot,
            uri: uri
        });
        sourceIds.push(sourceId);
        emit SourceRegistered(sourceId, msg.sender, payTo, pricePerCitation, contentRoot, passageCount, uri);
    }

    function updateSource(
        bytes32 sourceId,
        address payTo,
        uint64 pricePerCitation,
        bytes32 contentRoot,
        uint32 passageCount,
        bool active,
        string calldata uri
    ) external {
        Source storage s = _sources[sourceId];
        if (s.owner == address(0)) revert UnknownSource();
        if (s.owner != msg.sender) revert NotSourceOwner();
        if (payTo == address(0) || contentRoot == bytes32(0) || passageCount == 0) revert BadInput();
        if (contentRoot != s.contentRoot) s.version += 1;
        s.payTo = payTo;
        s.pricePerCitation = pricePerCitation;
        s.contentRoot = contentRoot;
        s.passageCount = passageCount;
        s.active = active;
        s.uri = uri;
        emit SourceUpdated(sourceId, payTo, pricePerCitation, contentRoot, passageCount, s.version, active, uri);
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
        Source storage s = _sources[sourceId];
        if (s.owner == address(0)) revert UnknownSource();
        if (!s.active) revert Inactive();
        if (cites.length == 0) revert BadInput();
        // the publisher cannot raise the price between the payer reading it and this transaction
        if (s.pricePerCitation != expectedPrice || s.version != expectedVersion) revert TermsChanged();

        address payer = answerPayer[answerId];
        if (payer == address(0)) {
            answerPayer[answerId] = msg.sender;
        } else if (payer != msg.sender) {
            revert NotAnswerPayer();
        }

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
        mapping(uint32 => bool) storage seen = cited[answerId][sourceId];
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

    // ------------------------------------------------------------------ views

    /// @notice Key under which a reported HSP payment id is remembered.
    function paymentKey(address payer, bytes32 sourceId, bytes32 hspPaymentId) public pure returns (bytes32) {
        return keccak256(abi.encode(payer, sourceId, hspPaymentId));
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

    /// @notice Double-hashed leaf, so a leaf can never be mistaken for an inner node.
    function leafOf(bytes32 sourceId, uint32 index, bytes32 textHash) public pure returns (bytes32) {
        return keccak256(bytes.concat(keccak256(abi.encode(sourceId, index, textHash))));
    }

    function verifyPassage(bytes32 sourceId, uint32 index, bytes32 textHash, bytes32[] calldata proof) external view returns (bool) {
        Source storage s = _sources[sourceId];
        if (s.owner == address(0) || index >= s.passageCount) return false;
        return _verify(proof, s.contentRoot, leafOf(sourceId, index, textHash));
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
