// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "forge-std/Test.sol";
import {FootnoteLedger} from "../src/FootnoteLedger.sol";

/// v2 additions: bonds and retirement, batched citation records, reads, claims; plus a gas comparison.
contract FootnoteLedgerV2Test is Test {
    FootnoteLedger ledger;
    bytes32 constant SRC = keccak256("blog.example");
    bytes32 constant FREE = keccak256("free-reads.example");
    uint256 constant BOND = 0.01 ether;
    address publisher = address(0xA11CE);
    address payTo = address(0xB0B);
    address payer;
    uint256 payerKey;
    address stranger;
    uint256 strangerKey;

    bytes32[4] textHashes;
    bytes32[4] leaves;
    bytes32 root;

    function _pair(bytes32 a, bytes32 b) internal pure returns (bytes32) {
        return a < b ? keccak256(abi.encode(a, b)) : keccak256(abi.encode(b, a));
    }

    function setUp() public {
        (payer, payerKey) = makeAddrAndKey("payer");
        (stranger, strangerKey) = makeAddrAndKey("stranger");
        ledger = new FootnoteLedger(BOND, address(0), 0, 0);
        vm.deal(publisher, 10 ether);
        for (uint32 i = 0; i < 4; i++) {
            textHashes[i] = keccak256(abi.encodePacked("passage ", i));
            leaves[i] = ledger.leafOf(SRC, i, textHashes[i]);
        }
        root = _pair(_pair(leaves[0], leaves[1]), _pair(leaves[2], leaves[3]));
        vm.startPrank(publisher);
        ledger.registerSource{value: BOND}(SRC, payTo, 10_000, 5_000, 0, root, 4, "https://blog.example/pub");
        ledger.registerSource{value: BOND}(FREE, payTo, 10_000, 0, 0, root, 4, "https://free.example/pub");
        vm.stopPrank();
    }

    function _proof(uint32 i) internal view returns (bytes32[] memory p) {
        p = new bytes32[](2);
        if (i == 0) (p[0], p[1]) = (leaves[1], _pair(leaves[2], leaves[3]));
        if (i == 1) (p[0], p[1]) = (leaves[0], _pair(leaves[2], leaves[3]));
        if (i == 2) (p[0], p[1]) = (leaves[3], _pair(leaves[0], leaves[1]));
        if (i == 3) (p[0], p[1]) = (leaves[2], _pair(leaves[0], leaves[1]));
    }

    function _recordOne(bytes32 answerId, uint32 i) internal {
        FootnoteLedger.Citation[] memory cs = new FootnoteLedger.Citation[](1);
        cs[0] = FootnoteLedger.Citation(i, textHashes[i], _proof(i));
        vm.prank(payer);
        ledger.recordCitations(answerId, SRC, cs, 10_000, 1);
    }

    function _idx(uint32 a) internal pure returns (uint32[] memory x) {
        x = new uint32[](1);
        x[0] = a;
    }

    function _idx(uint32 a, uint32 b) internal pure returns (uint32[] memory x) {
        x = new uint32[](2);
        (x[0], x[1]) = (a, b);
    }

    // ------------------------------------------------------------------ bond

    function test_register_needs_the_minimum_bond() public {
        vm.prank(publisher);
        vm.expectRevert(FootnoteLedger.BondTooSmall.selector);
        ledger.registerSource{value: BOND - 1}(keccak256("x"), payTo, 1, 0, 0, root, 4, "");
        assertEq(ledger.minBond(), BOND);
        vm.prank(publisher);
        ledger.registerSource{value: BOND * 3}(keccak256("x"), payTo, 1, 0, 0, root, 4, ""); // more is kept as bond
        assertEq(ledger.getSource(keccak256("x")).bond, BOND * 3);
    }

    function test_bond_locked_until_retired_and_delay_then_paid_back_once() public {
        vm.prank(publisher);
        vm.expectRevert(FootnoteLedger.NotRetired.selector);
        ledger.withdrawBond(SRC);

        vm.prank(stranger);
        vm.expectRevert(FootnoteLedger.NotSourceOwner.selector);
        ledger.retireSource(SRC);

        vm.prank(publisher);
        ledger.retireSource(SRC);
        FootnoteLedger.Source memory s = ledger.getSource(SRC);
        assertTrue(s.retired);
        assertFalse(s.active);
        assertEq(s.bondUnlockAt, block.timestamp + 7 days);

        vm.prank(publisher);
        vm.expectRevert(FootnoteLedger.BondLocked.selector);
        ledger.withdrawBond(SRC);

        vm.warp(vm.getBlockTimestamp() + 7 days);
        vm.prank(stranger);
        vm.expectRevert(FootnoteLedger.NotSourceOwner.selector);
        ledger.withdrawBond(SRC);

        uint256 before = publisher.balance;
        vm.prank(publisher);
        ledger.withdrawBond(SRC);
        assertEq(publisher.balance, before + BOND);
        assertEq(ledger.getSource(SRC).bond, 0);
        assertEq(address(ledger).balance, BOND); // FREE's bond is still held

        vm.prank(publisher);
        vm.expectRevert(FootnoteLedger.NoBond.selector);
        ledger.withdrawBond(SRC);
    }

    function test_retired_source_cannot_come_back_or_be_cited_but_debts_still_settle() public {
        _recordOne(keccak256("a"), 0);
        vm.startPrank(publisher);
        ledger.retireSource(SRC);
        vm.expectRevert(FootnoteLedger.Retired.selector);
        ledger.updateSource(SRC, payTo, 10_000, 5_000, 0, root, 4, true, "");
        vm.expectRevert(FootnoteLedger.Retired.selector);
        ledger.retireSource(SRC);
        vm.stopPrank();

        FootnoteLedger.Citation[] memory cs = new FootnoteLedger.Citation[](1);
        cs[0] = FootnoteLedger.Citation(1, textHashes[1], _proof(1));
        vm.prank(payer);
        vm.expectRevert(FootnoteLedger.Inactive.selector);
        ledger.recordCitations(keccak256("b"), SRC, cs, 10_000, 1);
        vm.prank(payer);
        vm.expectRevert(FootnoteLedger.Inactive.selector);
        ledger.recordCitationBatch(SRC, keccak256("batch"), 3, 10_000, 1, "");

        // the existing debt can still be reported and confirmed
        vm.prank(payer);
        uint256 id = ledger.reportPayment(SRC, 10_000, keccak256("PAY-1"), bytes32(uint256(1)), 133);
        vm.prank(payTo);
        ledger.confirmPayment(id);
        assertEq(ledger.tabOf(payer, SRC).paid, 10_000);
    }

    // ----------------------------------------------------------------- batch

    function test_batch_adds_to_the_tab_and_is_stored() public {
        bytes32 a1 = keccak256("answer-1");
        bytes32 a2 = keccak256("answer-2");
        bytes32 l0 = ledger.batchLeafOf(payer, a1, SRC, 0, textHashes[0]);
        bytes32 l1 = ledger.batchLeafOf(payer, a1, SRC, 2, textHashes[2]);
        bytes32 l2 = ledger.batchLeafOf(payer, a2, SRC, 0, textHashes[0]);
        bytes32 broot = _pair(_pair(l0, l1), l2); // three leaves: the unpaired one is carried up

        vm.prank(payer);
        uint256 id = ledger.recordCitationBatch(SRC, broot, 3, 10_000, 1, "https://payer.example/api/batches/0");
        assertEq(id, 0);
        assertEq(ledger.batchCount(), 1);
        FootnoteLedger.Batch memory b = ledger.getBatch(0);
        assertEq(b.payer, payer);
        assertEq(b.sourceId, SRC);
        assertEq(b.root, broot);
        assertEq(b.count, 3);
        assertEq(b.price, 10_000);
        assertEq(b.version, 1);
        assertEq(b.at, block.timestamp);
        assertEq(b.uri, "https://payer.example/api/batches/0");
        FootnoteLedger.Tab memory t = ledger.tabOf(payer, SRC);
        assertEq(t.due, 30_000);
        assertEq(t.citations, 3);
        assertEq(t.batched, 3);
        assertEq(b.contentRoot, root);

        // anyone can check a published citation against the stored root
        bytes32[] memory p = new bytes32[](2);
        (p[0], p[1]) = (l1, l2);
        assertTrue(ledger.verifyBatchCitation(0, a1, 0, textHashes[0], p));
        assertFalse(ledger.verifyBatchCitation(0, a1, 1, textHashes[0], p));
        assertFalse(ledger.verifyBatchCitation(9, a1, 0, textHashes[0], p));
        bytes32[] memory p2 = new bytes32[](1);
        p2[0] = _pair(l0, l1);
        assertTrue(ledger.verifyBatchCitation(0, a2, 0, textHashes[0], p2));
    }

    function test_batch_root_once_per_payer_and_terms_checked() public {
        vm.startPrank(payer);
        ledger.recordCitationBatch(SRC, keccak256("r"), 5, 10_000, 1, "");
        vm.expectRevert(FootnoteLedger.AlreadyRecorded.selector); // a retried transaction cannot charge twice
        ledger.recordCitationBatch(SRC, keccak256("r"), 5, 10_000, 1, "");
        vm.expectRevert(FootnoteLedger.BadInput.selector);
        ledger.recordCitationBatch(SRC, keccak256("r2"), 0, 10_000, 1, "");
        vm.expectRevert(FootnoteLedger.BadInput.selector);
        ledger.recordCitationBatch(SRC, bytes32(0), 1, 10_000, 1, "");
        vm.expectRevert(FootnoteLedger.TermsChanged.selector);
        ledger.recordCitationBatch(SRC, keccak256("r3"), 1, 9_999, 1, "");
        vm.expectRevert(FootnoteLedger.TermsChanged.selector);
        ledger.recordCitationBatch(SRC, keccak256("r3"), 1, 10_000, 2, "");
        vm.expectRevert(FootnoteLedger.UnknownSource.selector);
        ledger.recordCitationBatch(keccak256("nope"), keccak256("r3"), 1, 10_000, 1, "");
        vm.stopPrank();
        // another payer recording the same root only charges itself
        vm.prank(stranger);
        ledger.recordCitationBatch(SRC, keccak256("r"), 2, 10_000, 1, "");
        assertEq(ledger.tabOf(payer, SRC).due, 50_000);
        assertEq(ledger.tabOf(stranger, SRC).due, 20_000);
        vm.expectRevert(FootnoteLedger.UnknownBatch.selector);
        ledger.getBatch(5);
    }

    function test_batch_leaf_matches_typescript() public view {
        // pinned from src/chain/ledger.ts batchLeaf() with the same inputs (viem encodeAbiParameters + keccak256 twice)
        bytes32 leaf = ledger.batchLeafOf(address(0xCAFE), keccak256("answer-1"), keccak256("blog.example"), 7, keccak256("passage "));
        assertEq(leaf, 0x41fd56135832114fd1e35e59943954d85ae6c758c352565ac1f8f5a8135951e4);
    }

    // ----------------------------------------------------------------- reads

    function test_reads_add_to_the_tab_once_per_receipts_root() public {
        vm.startPrank(payer);
        uint128 amount = ledger.recordReads(SRC, keccak256("receipts-1"), 6, 5_000, 1, "https://payer.example/api/reads/1");
        assertEq(amount, 30_000);
        FootnoteLedger.Tab memory t = ledger.tabOf(payer, SRC);
        assertEq(t.due, 30_000);
        assertEq(t.reads, 6);
        assertEq(t.citations, 0);
        assertEq(t.batched, 0);
        vm.expectRevert(FootnoteLedger.AlreadyRecorded.selector);
        ledger.recordReads(SRC, keccak256("receipts-1"), 6, 5_000, 1, "https://payer.example/api/reads/1");
        vm.expectRevert(FootnoteLedger.TermsChanged.selector);
        ledger.recordReads(SRC, keccak256("receipts-2"), 6, 4_000, 1, "https://payer.example/api/reads/1");
        vm.expectRevert(FootnoteLedger.BadInput.selector);
        ledger.recordReads(SRC, keccak256("receipts-2"), 0, 5_000, 1, "https://payer.example/api/reads/1");
        vm.expectRevert(FootnoteLedger.ReadsFree.selector);
        ledger.recordReads(FREE, keccak256("receipts-2"), 3, 0, 1, "https://payer.example/api/reads/1");
        vm.stopPrank();

        // reads are paid like citations: report and confirm against the same tab
        vm.prank(payer);
        uint256 id = ledger.reportPayment(SRC, 30_000, keccak256("PAY-R"), bytes32(uint256(2)), 133);
        vm.prank(publisher);
        ledger.confirmPayment(id);
        assertEq(ledger.tabOf(payer, SRC).paid, 30_000);
    }

    function test_read_price_raised_before_the_record_lands_reverts() public {
        vm.prank(publisher);
        ledger.updateSource(SRC, payTo, 10_000, 500_000, 0, root, 4, true, "");
        vm.prank(payer);
        vm.expectRevert(FootnoteLedger.TermsChanged.selector);
        ledger.recordReads(SRC, keccak256("receipts-1"), 6, 5_000, 1, "https://payer.example/api/reads/1");
    }

    // ---------------------------------------------------------------- claims

    function _sig(uint256 key, bytes32 answerId) internal pure returns (bytes memory) {
        bytes32 digest = keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", answerId));
        (uint8 v, bytes32 r, bytes32 s_) = vm.sign(key, digest);
        return abi.encodePacked(r, s_, v);
    }

    function _file(address by, bytes32 answerId, uint32[] memory indexes) internal returns (uint256) {
        bytes memory sig = _sig(payerKey, answerId);
        vm.prank(by);
        return ledger.fileClaim(SRC, payer, answerId, indexes, "https://blog.example/audit", bytes32(0), sig);
    }

    function test_answer_signer_matches_personal_sign() public view {
        bytes32 a = keccak256("a");
        assertEq(ledger.answerSigner(a, _sig(payerKey, a)), payer);
        assertTrue(ledger.answerSigner(keccak256("b"), _sig(payerKey, a)) != payer);
    }

    function test_claim_needs_the_payers_signature_over_that_answer() public {
        bytes32 a = keccak256("a");
        bytes memory good = _sig(payerKey, a);
        vm.startPrank(publisher);
        vm.expectRevert(FootnoteLedger.BadSignature.selector); // signed by someone else
        ledger.fileClaim(SRC, payer, a, _idx(1), "", bytes32(0), _sig(strangerKey, a));
        vm.expectRevert(FootnoteLedger.BadSignature.selector); // the payer's signature, but over another answer
        ledger.fileClaim(SRC, payer, a, _idx(1), "", bytes32(0), _sig(payerKey, keccak256("other")));
        vm.expectRevert(FootnoteLedger.BadSignature.selector); // a good signature for a different payer
        ledger.fileClaim(SRC, stranger, a, _idx(1), "", bytes32(0), good);
        vm.expectRevert(FootnoteLedger.BadSignature.selector); // wrong length
        ledger.fileClaim(SRC, payer, a, _idx(1), "", bytes32(0), bytes.concat(good, hex"00"));

        // the malleable twin (n - s, flipped v) recovers the same key but is refused
        (bytes32 r, bytes32 s_, uint8 v) = (bytes32(0), bytes32(0), uint8(0));
        assembly {
            r := mload(add(good, 32))
            s_ := mload(add(good, 64))
            v := byte(0, mload(add(good, 96)))
        }
        uint256 n = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;
        bytes memory twin = abi.encodePacked(r, bytes32(n - uint256(s_)), v == 27 ? uint8(28) : uint8(27));
        assertEq(ecrecover(keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", a)), v == 27 ? 28 : 27, r, bytes32(n - uint256(s_))), payer);
        vm.expectRevert(FootnoteLedger.BadSignature.selector);
        ledger.fileClaim(SRC, payer, a, _idx(1), "", bytes32(0), twin);
        // v must be 27 or 28
        vm.expectRevert(FootnoteLedger.BadSignature.selector);
        ledger.fileClaim(SRC, payer, a, _idx(1), "", bytes32(0), abi.encodePacked(r, s_, uint8(v - 27)));

        uint256 id = ledger.fileClaim(SRC, payer, a, _idx(1), "", bytes32(0), good);
        vm.stopPrank();
        assertEq(ledger.getClaim(id).payer, payer);
    }

    function test_claim_filed_by_owner_or_payto_only_and_well_formed() public {
        bytes32 a = keccak256("a");
        bytes memory sig = _sig(payerKey, a);
        vm.prank(stranger);
        vm.expectRevert(FootnoteLedger.NotSourceOwner.selector);
        ledger.fileClaim(SRC, payer, a, _idx(1), "", bytes32(0), sig);
        vm.startPrank(payTo);
        vm.expectRevert(FootnoteLedger.BadInput.selector);
        ledger.fileClaim(SRC, payer, a, _idx(1, 1), "", bytes32(0), sig); // duplicate
        vm.expectRevert(FootnoteLedger.BadInput.selector);
        ledger.fileClaim(SRC, payer, a, _idx(4), "", bytes32(0), sig); // out of range
        vm.expectRevert(FootnoteLedger.BadInput.selector);
        ledger.fileClaim(SRC, payer, a, new uint32[](0), "", bytes32(0), sig);
        vm.expectRevert(FootnoteLedger.BadInput.selector);
        ledger.fileClaim(SRC, address(0), a, _idx(1), "", bytes32(0), sig);
        vm.expectRevert(FootnoteLedger.UnknownSource.selector);
        ledger.fileClaim(keccak256("nope"), payer, a, _idx(1), "", bytes32(0), sig);
        vm.stopPrank();

        _recordOne(a, 0);
        vm.prank(payTo);
        vm.expectRevert(abi.encodeWithSelector(FootnoteLedger.AlreadyCited.selector, uint32(0)));
        ledger.fileClaim(SRC, payer, a, _idx(0, 3), "", bytes32(0), sig);
        vm.prank(payTo);
        vm.expectRevert(FootnoteLedger.BadInput.selector);
        ledger.fileClaim(SRC, payer, a, _idx(3, 1), "", bytes32(0), sig); // v3: strictly ascending

        uint256 id = _file(payTo, a, _idx(1, 3));
        FootnoteLedger.Claim memory c = ledger.getClaim(id);
        assertEq(c.sourceId, SRC);
        assertEq(c.payer, payer);
        assertEq(c.claimant, payTo);
        assertEq(c.answerId, a);
        assertEq(c.price, 10_000);
        assertEq(c.version, 1);
        assertEq(c.filedAt, block.timestamp);
        assertEq(uint8(c.status), uint8(FootnoteLedger.ClaimStatus.Open));
        assertEq(c.indexes.length, 2);
        assertEq(c.indexes[0], 1);
        assertEq(c.evidenceUri, "https://blog.example/audit");
        assertEq(ledger.claimCount(), 1);
    }

    function test_more_than_16_indexes_reverts() public {
        // a source with 20 passages
        bytes32 big = keccak256("twenty.example");
        vm.prank(publisher);
        ledger.registerSource{value: BOND}(big, payTo, 10_000, 0, 0, root, 20, "");
        bytes32 a = keccak256("a");
        uint32[] memory many = new uint32[](17);
        for (uint32 i = 0; i < 17; i++) many[i] = i;
        bytes memory sig = _sig(payerKey, a);
        vm.prank(publisher);
        vm.expectRevert(FootnoteLedger.BadInput.selector);
        ledger.fileClaim(big, payer, a, many, "", bytes32(0), sig);
        uint32[] memory sixteen = new uint32[](16);
        for (uint32 i = 0; i < 16; i++) sixteen[i] = i;
        vm.prank(publisher);
        ledger.fileClaim(big, payer, a, sixteen, "", bytes32(0), sig);
    }

    function test_one_open_claim_per_payer_answer_and_source() public {
        bytes32 a = keccak256("a");
        uint256 first = _file(publisher, a, _idx(1));
        (bool open, uint256 which) = ledger.openClaimOf(payer, a, SRC);
        assertTrue(open);
        assertEq(which, first);

        bytes memory sig = _sig(payerKey, a);
        vm.prank(payTo); // also for the other party of the same source
        vm.expectRevert(abi.encodeWithSelector(FootnoteLedger.ClaimOpen.selector, first));
        ledger.fileClaim(SRC, payer, a, _idx(2), "", bytes32(0), sig);

        // another answer, or another source, is a separate slot
        _file(publisher, keccak256("b"), _idx(2));
        vm.prank(publisher);
        ledger.fileClaim(FREE, payer, a, _idx(2), "", bytes32(0), sig);

        vm.prank(publisher);
        ledger.withdrawClaim(first);
        (open,) = ledger.openClaimOf(payer, a, SRC);
        assertFalse(open);
        uint256 second = _file(publisher, a, _idx(2)); // a withdrawn claim does not close the slot
        vm.prank(payer);
        ledger.acceptClaim(second);
        (open,) = ledger.openClaimOf(payer, a, SRC);
        assertFalse(open);
        uint256 third = _file(publisher, a, _idx(3)); // nor does an accepted one
        vm.prank(payer);
        ledger.refuteClaim(third, "not used");
        (open,) = ledger.openClaimOf(payer, a, SRC);
        assertFalse(open);
        // v3: a refuted claim closes (payer, answer, source) for new claims
        vm.prank(publisher);
        vm.expectRevert(FootnoteLedger.ClaimClosed.selector);
        ledger.fileClaim(SRC, payer, a, _idx(1), "", bytes32(0), sig);
    }

    function test_filing_on_a_retired_or_paused_source_reverts() public {
        bytes32 a = keccak256("a");
        bytes memory sig = _sig(payerKey, a);
        vm.startPrank(publisher);
        ledger.updateSource(SRC, payTo, 10_000, 5_000, 0, root, 4, false, ""); // paused
        vm.expectRevert(FootnoteLedger.Inactive.selector);
        ledger.fileClaim(SRC, payer, a, _idx(1), "", bytes32(0), sig);
        ledger.updateSource(SRC, payTo, 10_000, 5_000, 0, root, 4, true, "");
        ledger.retireSource(SRC);
        vm.expectRevert(FootnoteLedger.Inactive.selector);
        ledger.fileClaim(SRC, payer, a, _idx(1), "", bytes32(0), sig);
        vm.stopPrank();
    }

    function test_accept_records_the_citations_and_grows_the_tab() public {
        bytes32 a = keccak256("a");
        uint256 id = _file(publisher, a, _idx(1, 3));

        vm.prank(stranger);
        vm.expectRevert(FootnoteLedger.NotClaimPayer.selector);
        ledger.acceptClaim(id);
        vm.prank(publisher);
        vm.expectRevert(FootnoteLedger.NotClaimPayer.selector);
        ledger.acceptClaim(id);

        vm.prank(payer);
        uint128 amount = ledger.acceptClaim(id);
        assertEq(amount, 20_000);
        FootnoteLedger.Tab memory t = ledger.tabOf(payer, SRC);
        assertEq(t.due, 20_000);
        assertEq(t.citations, 2);
        assertEq(t.batched, 0);
        assertTrue(ledger.isCited(payer, a, SRC, 1));
        assertTrue(ledger.isCited(payer, a, SRC, 3));
        FootnoteLedger.Claim memory c = ledger.getClaim(id);
        assertEq(uint8(c.status), uint8(FootnoteLedger.ClaimStatus.Accepted));
        assertEq(c.decidedAt, block.timestamp);

        vm.prank(payer);
        vm.expectRevert(FootnoteLedger.BadStatus.selector);
        ledger.acceptClaim(id);

        // a recorded passage cannot be claimed again, and a claimed citation is not recorded twice
        bytes memory sig = _sig(payerKey, a);
        vm.prank(publisher);
        vm.expectRevert(abi.encodeWithSelector(FootnoteLedger.AlreadyCited.selector, uint32(1)));
        ledger.fileClaim(SRC, payer, a, _idx(1), "", bytes32(0), sig);
        FootnoteLedger.Citation[] memory cs = new FootnoteLedger.Citation[](1);
        cs[0] = FootnoteLedger.Citation(3, textHashes[3], _proof(3));
        vm.prank(payer);
        vm.expectRevert(abi.encodeWithSelector(FootnoteLedger.AlreadyCited.selector, uint32(3)));
        ledger.recordCitations(a, SRC, cs, 10_000, 1);
    }

    function test_accept_fails_if_the_payer_recorded_the_passage_after_the_claim() public {
        bytes32 a = keccak256("a");
        uint256 id = _file(publisher, a, _idx(0, 2));
        _recordOne(a, 2); // the payer records it itself instead
        vm.prank(payer);
        vm.expectRevert(abi.encodeWithSelector(FootnoteLedger.AlreadyCited.selector, uint32(2)));
        ledger.acceptClaim(id);
        assertEq(ledger.tabOf(payer, SRC).due, 10_000); // only the passage it recorded
        vm.prank(payer);
        ledger.refuteClaim(id, "passage 2 was recorded; passage 0 was not used");
        assertEq(uint8(ledger.getClaim(id).status), uint8(FootnoteLedger.ClaimStatus.Refuted));
    }

    function test_accept_after_a_price_raise_and_content_update_charges_the_stored_price() public {
        bytes32 a = keccak256("a");
        uint256 id = _file(publisher, a, _idx(1, 2));
        vm.prank(publisher);
        ledger.updateSource(SRC, payTo, 1_000_000, 5_000, 0, keccak256("other content"), 4, true, ""); // 100x price, new root
        assertEq(ledger.getSource(SRC).version, 2);
        vm.prank(payer);
        uint128 amount = ledger.acceptClaim(id);
        assertEq(amount, 20_000); // 2 x 10_000, the price on the day it was filed
        assertEq(ledger.tabOf(payer, SRC).due, 20_000);
    }

    function test_accept_on_a_retired_source_works_and_settles() public {
        bytes32 a = keccak256("a");
        uint256 id = _file(publisher, a, _idx(2));
        vm.prank(publisher);
        ledger.retireSource(SRC);
        vm.prank(payer);
        ledger.acceptClaim(id);
        assertEq(ledger.tabOf(payer, SRC).due, 10_000);
        vm.prank(payer);
        uint256 st = ledger.reportPayment(SRC, 10_000, keccak256("PAY-C"), bytes32(uint256(3)), 133);
        vm.prank(payTo);
        ledger.confirmPayment(st);
        assertEq(ledger.tabOf(payer, SRC).paid, 10_000);
    }

    function test_refute_and_withdraw_permissions() public {
        bytes32 a = keccak256("a");
        uint256 c1 = _file(publisher, a, _idx(1));
        uint256 c2 = _file(publisher, keccak256("b"), _idx(2));

        vm.prank(publisher);
        vm.expectRevert(FootnoteLedger.NotClaimPayer.selector);
        ledger.refuteClaim(c1, "x");
        vm.prank(payer);
        ledger.refuteClaim(c1, "not used");
        vm.prank(payer);
        vm.expectRevert(FootnoteLedger.BadStatus.selector);
        ledger.acceptClaim(c1);

        vm.prank(payer);
        vm.expectRevert(FootnoteLedger.NotClaimant.selector);
        ledger.withdrawClaim(c2);
        vm.prank(stranger);
        vm.expectRevert(FootnoteLedger.NotClaimant.selector);
        ledger.withdrawClaim(c2);
        vm.prank(payTo); // the source's other party may withdraw it too
        ledger.withdrawClaim(c2);
        assertEq(uint8(ledger.getClaim(c2).status), uint8(FootnoteLedger.ClaimStatus.Withdrawn));
        vm.prank(publisher);
        vm.expectRevert(FootnoteLedger.BadStatus.selector);
        ledger.withdrawClaim(c2);

        vm.expectRevert(FootnoteLedger.UnknownClaim.selector);
        ledger.getClaim(7);
        assertEq(ledger.tabOf(payer, SRC).due, 0);
    }

    function test_read_leaf_matches_typescript() public view {
        // pinned from src/chain/ledger.ts readLeaf() with the same inputs
        assertEq(ledger.readLeafOf(keccak256("receipt-1"), 6), 0xcbcd3c51f1b0326064de7768a9a7b0b42ac3e6a6b1a8462ac94894af1db07f30);
    }

    // ------------------------------------------------------------------- gas

    function _layers(bytes32[] memory lv) internal pure returns (bytes32[][] memory L) {
        uint256 depth = 1;
        for (uint256 n = lv.length; n > 1; n = (n + 1) / 2) depth++;
        L = new bytes32[][](depth);
        L[0] = lv;
        for (uint256 d = 1; d < depth; d++) {
            bytes32[] memory prev = L[d - 1];
            bytes32[] memory next = new bytes32[]((prev.length + 1) / 2);
            for (uint256 i = 0; i < prev.length; i += 2) next[i / 2] = i + 1 < prev.length ? _pair(prev[i], prev[i + 1]) : prev[i];
            L[d] = next;
        }
    }

    function _proofFrom(bytes32[][] memory L, uint256 index) internal pure returns (bytes32[] memory p) {
        bytes32[] memory tmp = new bytes32[](L.length);
        uint256 k;
        uint256 i = index;
        for (uint256 d = 0; d + 1 < L.length; d++) {
            uint256 sib = i ^ 1;
            if (sib < L[d].length) tmp[k++] = L[d][sib];
            i /= 2;
        }
        p = new bytes32[](k);
        for (uint256 j = 0; j < k; j++) p[j] = tmp[j];
    }

    /// recordCitations with 3 proven passages of a 32-passage source vs one batch of 100 citations.
    function test_gas_per_answer_vs_batch() public {
        bytes32 big = keccak256("big.example");
        bytes32[] memory th = new bytes32[](32);
        bytes32[] memory lv = new bytes32[](32);
        for (uint32 i = 0; i < 32; i++) {
            th[i] = keccak256(abi.encodePacked("big passage ", i));
            lv[i] = ledger.leafOf(big, i, th[i]);
        }
        bytes32[][] memory L = _layers(lv);
        vm.prank(publisher);
        ledger.registerSource{value: BOND}(big, payTo, 10_000, 0, 0, L[L.length - 1][0], 32, "");

        FootnoteLedger.Citation[] memory cs = new FootnoteLedger.Citation[](3);
        cs[0] = FootnoteLedger.Citation(3, th[3], _proofFrom(L, 3));
        cs[1] = FootnoteLedger.Citation(17, th[17], _proofFrom(L, 17));
        cs[2] = FootnoteLedger.Citation(30, th[30], _proofFrom(L, 30));
        vm.prank(payer);
        uint256 g0 = gasleft();
        ledger.recordCitations(keccak256("first answer"), big, cs, 10_000, 1);
        uint256 firstAnswer = g0 - gasleft();
        vm.prank(payer);
        g0 = gasleft();
        ledger.recordCitations(keccak256("second answer"), big, cs, 10_000, 1);
        uint256 laterAnswer = g0 - gasleft();

        vm.prank(payer);
        g0 = gasleft();
        ledger.recordCitationBatch(big, keccak256("batch of 100"), 100, 10_000, 1, "https://payer.example/api/batches/0");
        uint256 batch100 = g0 - gasleft();

        console.log("recordCitations, 3 cites, first answer for this tab:", firstAnswer);
        console.log("recordCitations, 3 cites, later answer:", laterAnswer);
        console.log("recordCitationBatch, 100 cites:", batch100);
        console.log("per citation, per-answer records (later answer):", laterAnswer / 3);
        console.log("per citation, batch of 100:", batch100 / 100);
        // a batch has a fixed cost (it stores the batch); per citation it is at least ten times cheaper
        assertLt(batch100 * 10 / 100, laterAnswer / 3);
    }
}
