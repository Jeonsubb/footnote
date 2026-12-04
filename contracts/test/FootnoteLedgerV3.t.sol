// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "forge-std/Test.sol";
import {FootnoteLedger} from "../src/FootnoteLedger.sol";

contract RefusesPayment {
    receive() external payable {
        revert("no");
    }
}

/// v3 additions (design 005): training licence, content root per version, claim escalation to an arbiter,
/// rulings, expiry, credits.
contract FootnoteLedgerV3Test is Test {
    FootnoteLedger ledger;
    bytes32 constant SRC = keccak256("blog.example");
    bytes32 constant NOTRAIN = keccak256("no-training.example");
    uint256 constant BOND = 0.01 ether;
    uint256 constant FEE = 0.001 ether;
    uint256 constant DELAY = 2 days;
    address publisher = address(0xA11CE);
    address payTo = address(0xB0B);
    address arbiter = address(0xA2B17E2);
    address payer;
    uint256 payerKey;
    address stranger = address(0x5157);

    bytes32[4] textHashes;
    bytes32[4] leaves;
    bytes32 root;

    function _pair(bytes32 a, bytes32 b) internal pure returns (bytes32) {
        return a < b ? keccak256(abi.encode(a, b)) : keccak256(abi.encode(b, a));
    }

    function setUp() public {
        (payer, payerKey) = makeAddrAndKey("payer");
        ledger = new FootnoteLedger(BOND, arbiter, FEE, DELAY);
        vm.deal(publisher, 10 ether);
        vm.deal(payTo, 10 ether);
        vm.deal(stranger, 10 ether);
        for (uint32 i = 0; i < 4; i++) {
            textHashes[i] = keccak256(abi.encodePacked("passage ", i));
            leaves[i] = ledger.leafOf(SRC, i, textHashes[i]);
        }
        root = _pair(_pair(leaves[0], leaves[1]), _pair(leaves[2], leaves[3]));
        vm.startPrank(publisher);
        ledger.registerSource{value: BOND}(SRC, payTo, 10_000, 5_000, 3_000, root, 4, "https://blog.example/pub");
        ledger.registerSource{value: BOND}(NOTRAIN, payTo, 10_000, 5_000, 0, root, 4, "https://other.example/pub");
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

    function _idx(uint32 a, uint32 b, uint32 c) internal pure returns (uint32[] memory x) {
        x = new uint32[](3);
        (x[0], x[1], x[2]) = (a, b, c);
    }

    function _sig(bytes32 answerId) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(payerKey, keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", answerId)));
        return abi.encodePacked(r, s, v);
    }

    function _file(bytes32 answerId, uint32[] memory indexes) internal returns (uint256) {
        vm.prank(publisher);
        return ledger.fileClaim(SRC, payer, answerId, indexes, "https://blog.example/pub/claims/a.json", keccak256("evidence"), _sig(answerId));
    }

    function _refuted(bytes32 answerId, uint32[] memory indexes) internal returns (uint256 id) {
        id = _file(answerId, indexes);
        vm.prank(payer);
        ledger.refuteClaim(id, "batch:3");
    }

    function _escalated(bytes32 answerId, uint32[] memory indexes) internal returns (uint256 id) {
        id = _refuted(answerId, indexes);
        vm.prank(publisher);
        ledger.escalateClaim{value: FEE}(id);
    }

    function _status(uint256 id) internal view returns (uint8) {
        return uint8(ledger.getClaim(id).status);
    }

    // -------------------------------------------------------------- training

    function test_training_is_recorded_like_reads_with_its_own_counter() public {
        bytes32 r1 = keccak256("receipts 1");
        vm.prank(payer);
        vm.expectRevert(FootnoteLedger.TermsChanged.selector);
        ledger.recordTraining(SRC, r1, 4, 2_000, 1, "u");
        vm.prank(payer);
        ledger.recordTraining(SRC, r1, 4, 3_000, 1, "https://trainer.example/batches/r1");
        FootnoteLedger.Tab memory t = ledger.tabOf(payer, SRC);
        assertEq(t.due, 12_000);
        assertEq(t.trained, 4);
        assertEq(t.reads, 0);
        assertEq(t.citations, 0);
        assertTrue(ledger.trainRootUsed(ledger.recordKey(payer, SRC, r1)));

        vm.prank(payer);
        vm.expectRevert(FootnoteLedger.AlreadyRecorded.selector);
        ledger.recordTraining(SRC, r1, 4, 3_000, 1, "u");
        vm.prank(payer);
        vm.expectRevert(FootnoteLedger.TrainingFree.selector);
        ledger.recordTraining(NOTRAIN, r1, 4, 0, 1, "u");
        vm.prank(payer);
        vm.expectRevert(FootnoteLedger.BadInput.selector);
        ledger.recordTraining(SRC, keccak256("r2"), 0, 3_000, 1, "u");

        // another payer may use the same root: it is its own tab
        vm.prank(stranger);
        ledger.recordTraining(SRC, r1, 1, 3_000, 1, "u");
        assertEq(ledger.tabOf(stranger, SRC).trained, 1);
    }

    function test_a_root_paid_as_reads_cannot_be_paid_as_training_or_back() public {
        bytes32 r1 = keccak256("receipts 1");
        bytes32 r2 = keccak256("receipts 2");
        vm.startPrank(payer);
        ledger.recordReads(SRC, r1, 2, 5_000, 1, "u");
        vm.expectRevert(FootnoteLedger.AlreadyRecorded.selector);
        ledger.recordTraining(SRC, r1, 2, 3_000, 1, "u");
        ledger.recordTraining(SRC, r2, 2, 3_000, 1, "u");
        vm.expectRevert(FootnoteLedger.AlreadyRecorded.selector);
        ledger.recordReads(SRC, r2, 2, 5_000, 1, "u");
        vm.stopPrank();
        FootnoteLedger.Tab memory t = ledger.tabOf(payer, SRC);
        assertEq(t.reads, 2);
        assertEq(t.trained, 2);
        assertEq(t.due, 2 * 5_000 + 2 * 3_000);
    }

    function test_training_on_a_paused_source_or_after_price_change_reverts() public {
        vm.prank(publisher);
        ledger.updateSource(SRC, payTo, 10_000, 5_000, 9_000, root, 4, true, "");
        assertEq(ledger.getSource(SRC).pricePerTrain, 9_000);
        vm.prank(payer);
        vm.expectRevert(FootnoteLedger.TermsChanged.selector);
        ledger.recordTraining(SRC, keccak256("r"), 1, 3_000, 1, "u");
        vm.prank(publisher);
        ledger.updateSource(SRC, payTo, 10_000, 5_000, 9_000, root, 4, false, "");
        vm.prank(payer);
        vm.expectRevert(FootnoteLedger.Inactive.selector);
        ledger.recordTraining(SRC, keccak256("r"), 1, 9_000, 1, "u");
    }

    // ---------------------------------------------------------- version roots

    function test_the_root_of_every_version_is_kept() public {
        assertEq(ledger.versionRoot(SRC, 1), root);
        assertEq(ledger.versionRoot(SRC, 2), bytes32(0));
        bytes32 r2 = keccak256("content v2");
        bytes32 r3 = keccak256("content v3");
        vm.startPrank(publisher);
        ledger.updateSource(SRC, payTo, 10_000, 5_000, 3_000, root, 4, true, ""); // same root: no new version
        assertEq(ledger.getSource(SRC).version, 1);
        ledger.updateSource(SRC, payTo, 10_000, 5_000, 3_000, r2, 4, true, "");
        ledger.updateSource(SRC, payTo, 20_000, 5_000, 3_000, r3, 5, true, "");
        vm.stopPrank();
        assertEq(ledger.getSource(SRC).version, 3);
        assertEq(ledger.versionRoot(SRC, 1), root);
        assertEq(ledger.versionRoot(SRC, 2), r2);
        assertEq(ledger.versionRoot(SRC, 3), r3);
        assertEq(ledger.versionRoot(keccak256("nope"), 1), bytes32(0));
    }

    // -------------------------------------------------------- claims: filing

    function test_claim_stores_evidence_hash_and_needs_ascending_indexes() public {
        bytes32 a = keccak256("a");
        uint256 id = _file(a, _idx(1, 3));
        FootnoteLedger.Claim memory c = ledger.getClaim(id);
        assertEq(c.evidenceHash, keccak256("evidence"));
        assertEq(c.price, 10_000);
        assertEq(c.filedAt, vm.getBlockTimestamp());
        assertEq(c.refutedAt, 0);
        assertEq(c.escalatedAt, 0);
        assertEq(c.escalator, address(0));
        assertEq(uint8(c.status), 1);

        bytes memory sig = _sig(keccak256("b"));
        vm.startPrank(publisher);
        vm.expectRevert(FootnoteLedger.BadInput.selector);
        ledger.fileClaim(SRC, payer, keccak256("b"), _idx(2, 1), "", bytes32(0), sig);
        vm.expectRevert(FootnoteLedger.BadInput.selector);
        ledger.fileClaim(SRC, payer, keccak256("b"), _idx(2, 2), "", bytes32(0), sig);
        vm.stopPrank();
    }

    function test_refute_needs_a_short_reason_and_closes_the_triple_a_withdrawal_does_not() public {
        bytes32 a = keccak256("a");
        uint256 id = _file(a, _idx(1));
        bytes memory long = new bytes(281);
        vm.prank(payer);
        vm.expectRevert(FootnoteLedger.BadInput.selector);
        ledger.refuteClaim(id, string(long));
        vm.prank(stranger);
        vm.expectRevert(FootnoteLedger.NotClaimPayer.selector);
        ledger.refuteClaim(id, "no");

        vm.prank(publisher);
        ledger.withdrawClaim(id);
        assertFalse(ledger.claimClosed(ledger.claimKey(payer, a, SRC)));
        uint256 again = _file(a, _idx(1)); // withdrawn: may be filed again
        vm.prank(payer);
        ledger.refuteClaim(again, string(new bytes(280)));
        assertEq(ledger.getClaim(again).refutedAt, vm.getBlockTimestamp());
        assertTrue(ledger.claimClosed(ledger.claimKey(payer, a, SRC)));

        bytes memory sig = _sig(a);
        vm.prank(publisher);
        vm.expectRevert(FootnoteLedger.ClaimClosed.selector);
        ledger.fileClaim(SRC, payer, a, _idx(2), "", bytes32(0), sig);
        // another answer or source is a separate triple
        _file(keccak256("b"), _idx(2));
    }

    // ----------------------------------------------------- claims: escalation

    function test_escalation_needs_an_arbiter_the_exact_fee_and_the_claim_side() public {
        FootnoteLedger noArb = new FootnoteLedger(BOND, address(0), FEE, DELAY);
        vm.prank(publisher);
        noArb.registerSource{value: BOND}(SRC, payTo, 10_000, 0, 0, root, 4, "");
        bytes32 a = keccak256("a");
        bytes memory sig = _sig(a);
        vm.prank(publisher);
        uint256 nid = noArb.fileClaim(SRC, payer, a, _idx(1), "", bytes32(0), sig);
        vm.prank(payer);
        noArb.refuteClaim(nid, "no");
        vm.prank(publisher);
        vm.expectRevert(FootnoteLedger.NoArbiter.selector);
        noArb.escalateClaim{value: FEE}(nid);

        uint256 id = _refuted(a, _idx(1));
        vm.startPrank(publisher);
        vm.expectRevert(FootnoteLedger.BadFee.selector);
        ledger.escalateClaim{value: FEE - 1}(id);
        vm.expectRevert(FootnoteLedger.BadFee.selector);
        ledger.escalateClaim{value: FEE + 1}(id);
        vm.stopPrank();
        vm.prank(stranger);
        vm.expectRevert(FootnoteLedger.NotClaimant.selector);
        ledger.escalateClaim{value: FEE}(id);
        vm.deal(payer, 1 ether);
        vm.prank(payer);
        vm.expectRevert(FootnoteLedger.NotClaimant.selector);
        ledger.escalateClaim{value: FEE}(id);

        uint256 before = address(ledger).balance;
        vm.prank(payTo); // the other party of the source may escalate what the owner filed
        ledger.escalateClaim{value: FEE}(id);
        FootnoteLedger.Claim memory c = ledger.getClaim(id);
        assertEq(uint8(c.status), 5);
        assertEq(c.escalator, payTo);
        assertEq(c.escalatedAt, vm.getBlockTimestamp());
        assertEq(address(ledger).balance, before + FEE);
        (bool open, uint256 which) = ledger.openClaimOf(payer, a, SRC);
        assertTrue(open);
        assertEq(which, id);
        assertEq(ledger.arbiter(), arbiter);
        assertEq(ledger.escalationFee(), FEE);
        assertEq(ledger.rulingDelay(), DELAY);

        vm.prank(publisher);
        vm.expectRevert(FootnoteLedger.BadStatus.selector);
        ledger.escalateClaim{value: FEE}(id); // only once
    }

    function test_escalation_windows_refuted_within_seven_days_open_after_seven_days() public {
        uint256 late = _refuted(keccak256("late"), _idx(1));
        vm.warp(vm.getBlockTimestamp() + 7 days + 1);
        vm.prank(publisher);
        vm.expectRevert(FootnoteLedger.TooLate.selector);
        ledger.escalateClaim{value: FEE}(late);

        uint256 open = _file(keccak256("open"), _idx(1));
        vm.warp(vm.getBlockTimestamp() + 7 days - 1);
        vm.prank(publisher);
        vm.expectRevert(FootnoteLedger.TooEarly.selector);
        ledger.escalateClaim{value: FEE}(open);
        vm.warp(vm.getBlockTimestamp() + 1);
        vm.prank(publisher);
        ledger.escalateClaim{value: FEE}(open); // the payer never answered
        assertEq(_status(open), 5);
        // escalating an unanswered claim closes the triple too
        assertTrue(ledger.claimClosed(ledger.claimKey(payer, keccak256("open"), SRC)));

        uint256 withdrawn = _file(keccak256("w"), _idx(1));
        vm.prank(publisher);
        ledger.withdrawClaim(withdrawn);
        vm.warp(vm.getBlockTimestamp() + 8 days);
        vm.prank(publisher);
        vm.expectRevert(FootnoteLedger.BadStatus.selector);
        ledger.escalateClaim{value: FEE}(withdrawn);
    }

    function test_the_payer_may_still_accept_an_escalated_claim_and_the_fee_goes_back() public {
        bytes32 a = keccak256("a");
        uint256 id = _escalated(a, _idx(1, 2));
        vm.prank(publisher);
        vm.expectRevert(FootnoteLedger.BadStatus.selector);
        ledger.withdrawClaim(id); // only an open claim can be withdrawn
        vm.prank(payer);
        uint128 amount = ledger.acceptClaim(id);
        assertEq(amount, 20_000);
        assertEq(_status(id), 2);
        assertEq(ledger.creditOf(publisher), FEE);
        assertEq(ledger.tabOf(payer, SRC).due, 20_000);
        assertTrue(ledger.isCited(payer, a, SRC, 1));
        (bool open,) = ledger.openClaimOf(payer, a, SRC);
        assertFalse(open);
        vm.warp(vm.getBlockTimestamp() + DELAY);
        vm.prank(arbiter);
        vm.expectRevert(FootnoteLedger.BadStatus.selector);
        ledger.ruleClaim(id, _idx(1), 10_000, bytes32(0), "");
    }

    // ---------------------------------------------------------- claims: rulings

    function test_only_the_arbiter_rules_and_only_between_the_delay_and_the_deadline() public {
        uint256 id = _escalated(keccak256("a"), _idx(1));
        vm.prank(publisher);
        vm.expectRevert(FootnoteLedger.NotArbiter.selector);
        ledger.ruleClaim(id, _idx(1), 10_000, bytes32(0), "");
        vm.prank(payer);
        vm.expectRevert(FootnoteLedger.NotArbiter.selector);
        ledger.ruleClaim(id, new uint32[](0), 10_000, bytes32(0), "");

        vm.warp(vm.getBlockTimestamp() + DELAY - 1);
        vm.prank(arbiter);
        vm.expectRevert(FootnoteLedger.TooEarly.selector);
        ledger.ruleClaim(id, _idx(1), 10_000, bytes32(0), "");

        vm.warp(vm.getBlockTimestamp() + 14 days); // past the deadline
        vm.prank(arbiter);
        vm.expectRevert(FootnoteLedger.TooLate.selector);
        ledger.ruleClaim(id, _idx(1), 10_000, bytes32(0), "");

        uint256 open = _refuted(keccak256("b"), _idx(1));
        vm.prank(arbiter);
        vm.expectRevert(FootnoteLedger.BadStatus.selector); // not escalated
        ledger.ruleClaim(open, _idx(1), 10_000, bytes32(0), "");
    }

    function test_ruling_indexes_must_be_an_ascending_subset_and_the_price_at_most_the_claims() public {
        uint256 id = _escalated(keccak256("a"), _idx(0, 2, 3));
        vm.warp(vm.getBlockTimestamp() + DELAY);
        vm.startPrank(arbiter);
        vm.expectRevert(FootnoteLedger.BadInput.selector);
        ledger.ruleClaim(id, _idx(1), 10_000, bytes32(0), ""); // not claimed
        vm.expectRevert(FootnoteLedger.BadInput.selector);
        ledger.ruleClaim(id, _idx(3, 2), 10_000, bytes32(0), ""); // not ascending
        vm.expectRevert(FootnoteLedger.BadInput.selector);
        ledger.ruleClaim(id, _idx(2, 2), 10_000, bytes32(0), ""); // duplicate
        vm.expectRevert(FootnoteLedger.BadInput.selector);
        ledger.ruleClaim(id, _idx(2), 10_001, bytes32(0), ""); // above the stored price
        vm.expectRevert(FootnoteLedger.BadInput.selector);
        ledger.ruleClaim(id, _idx(2), 10_000, bytes32(0), string(new bytes(281)));
        vm.stopPrank();
        assertEq(_status(id), 5);
    }

    function test_upheld_charges_the_ruling_price_and_skips_what_was_recorded_meanwhile() public {
        bytes32 a = keccak256("a");
        uint256 id = _escalated(a, _idx(1, 2, 3));
        _recordOne(a, 2); // the payer recorded #2 after the claim was filed
        uint128 dueBefore = ledger.tabOf(payer, SRC).due;
        uint64 citesBefore = ledger.tabOf(payer, SRC).citations;
        vm.warp(vm.getBlockTimestamp() + DELAY);
        vm.expectEmit(true, true, true, true);
        emit FootnoteLedger.CitationsRecorded(a, payer, SRC, 1, 1, 8_000, _idx(1));
        vm.prank(arbiter);
        ledger.ruleClaim(id, _idx(1, 2), 8_000, keccak256("ruling record"), "receipt-backed: #1, #2; #2 recorded meanwhile");
        FootnoteLedger.Claim memory c = ledger.getClaim(id);
        assertEq(uint8(c.status), 6); // upheld
        assertEq(c.rulingHash, keccak256("ruling record"));
        assertEq(c.ruledAt, vm.getBlockTimestamp());
        FootnoteLedger.Tab memory t = ledger.tabOf(payer, SRC);
        assertEq(t.due, dueBefore + 8_000); // #1 only, at the ruling's price
        assertEq(t.citations, citesBefore + 1);
        assertTrue(ledger.isCited(payer, a, SRC, 1));
        assertFalse(ledger.isCited(payer, a, SRC, 3)); // not upheld
        assertEq(ledger.creditOf(publisher), FEE);
        assertEq(ledger.creditOf(payer), 0);
        (bool open,) = ledger.openClaimOf(payer, a, SRC);
        assertFalse(open);
        assertTrue(ledger.claimClosed(ledger.claimKey(payer, a, SRC)));
        vm.prank(arbiter);
        vm.expectRevert(FootnoteLedger.BadStatus.selector);
        ledger.ruleClaim(id, _idx(3), 8_000, bytes32(0), ""); // no second ruling
    }

    function test_mooted_when_every_upheld_passage_was_recorded_meanwhile() public {
        bytes32 a = keccak256("a");
        uint256 id = _escalated(a, _idx(1, 2));
        _recordOne(a, 1);
        _recordOne(a, 2);
        uint128 dueBefore = ledger.tabOf(payer, SRC).due;
        vm.warp(vm.getBlockTimestamp() + DELAY);
        vm.prank(arbiter);
        ledger.ruleClaim(id, _idx(1, 2), 10_000, bytes32(0), "both recorded after filing");
        assertEq(_status(id), 9);
        assertEq(ledger.tabOf(payer, SRC).due, dueBefore);
        assertEq(ledger.creditOf(publisher), FEE);
    }

    function test_dismissed_sends_the_fee_to_the_payer_and_charges_nothing() public {
        bytes32 a = keccak256("a");
        uint256 id = _escalated(a, _idx(1));
        vm.warp(vm.getBlockTimestamp() + DELAY);
        vm.prank(arbiter);
        ledger.ruleClaim(id, new uint32[](0), 10_000, keccak256("r"), "no receipt covers #1");
        assertEq(_status(id), 7);
        assertEq(ledger.tabOf(payer, SRC).due, 0);
        assertFalse(ledger.isCited(payer, a, SRC, 1));
        assertEq(ledger.creditOf(payer), FEE);
        assertEq(ledger.creditOf(publisher), 0);
    }

    function test_an_unruled_escalation_expires_after_the_deadline_and_the_fee_goes_back() public {
        bytes32 a = keccak256("a");
        uint256 id = _escalated(a, _idx(1));
        vm.warp(vm.getBlockTimestamp() + 14 days - 1);
        vm.expectRevert(FootnoteLedger.TooEarly.selector);
        ledger.expireEscalation(id);
        vm.warp(vm.getBlockTimestamp() + 1);
        vm.prank(stranger); // anyone
        ledger.expireEscalation(id);
        assertEq(_status(id), 8);
        assertEq(ledger.creditOf(publisher), FEE);
        vm.expectRevert(FootnoteLedger.BadStatus.selector);
        ledger.expireEscalation(id);
        bytes memory sig = _sig(a);
        vm.prank(publisher);
        vm.expectRevert(FootnoteLedger.ClaimClosed.selector);
        ledger.fileClaim(SRC, payer, a, _idx(2), "", bytes32(0), sig);
    }

    function test_a_ruling_works_on_a_source_retired_after_escalation() public {
        bytes32 a = keccak256("a");
        uint256 id = _escalated(a, _idx(1));
        vm.prank(publisher);
        ledger.retireSource(SRC);
        vm.warp(vm.getBlockTimestamp() + DELAY);
        vm.prank(arbiter);
        ledger.ruleClaim(id, _idx(1), 10_000, bytes32(0), "");
        assertEq(_status(id), 6);
        assertEq(ledger.tabOf(payer, SRC).due, 10_000);
    }

    // -------------------------------------------------------------- credits

    function test_credits_are_withdrawn_once() public {
        uint256 id = _escalated(keccak256("a"), _idx(1));
        vm.warp(vm.getBlockTimestamp() + DELAY);
        vm.prank(arbiter);
        ledger.ruleClaim(id, _idx(1), 10_000, bytes32(0), "");
        uint256 before = publisher.balance;
        vm.prank(publisher);
        ledger.withdrawCredit();
        assertEq(publisher.balance, before + FEE);
        assertEq(ledger.creditOf(publisher), 0);
        vm.prank(publisher);
        vm.expectRevert(FootnoteLedger.NoCredit.selector);
        ledger.withdrawCredit();

        vm.prank(stranger); // nothing credited
        vm.expectRevert(FootnoteLedger.NoCredit.selector);
        ledger.withdrawCredit();
    }

    function test_dismissal_credit_for_a_contract_that_refuses_ether_is_kept() public {
        // the escalator is a contract that refuses ether: its credit stays until it can take it
        RefusesPayment owner = new RefusesPayment();
        bytes32 src = keccak256("contract-owned");
        vm.deal(address(owner), 1 ether);
        vm.prank(address(owner));
        ledger.registerSource{value: BOND}(src, address(owner), 10_000, 0, 0, root, 4, "");
        bytes32 a = keccak256("a");
        bytes memory sig = _sig(a);
        vm.prank(address(owner));
        uint256 id = ledger.fileClaim(src, payer, a, _idx(1), "", bytes32(0), sig);
        vm.prank(payer);
        ledger.refuteClaim(id, "no");
        vm.prank(address(owner));
        ledger.escalateClaim{value: FEE}(id);
        vm.prank(payer);
        ledger.acceptClaim(id);
        assertEq(ledger.creditOf(address(owner)), FEE);
        vm.prank(address(owner));
        vm.expectRevert(FootnoteLedger.CreditTransferFailed.selector);
        ledger.withdrawCredit();
        assertEq(ledger.creditOf(address(owner)), FEE);
    }

    function test_sizes_fit_and_claim_lifecycle_gas() public {
        bytes32 a = keccak256("gas");
        uint256 g = gasleft();
        uint256 id = _file(a, _idx(1, 2, 3));
        emit log_named_uint("fileClaim (3 indexes)", g - gasleft());
        g = gasleft();
        vm.prank(payer);
        ledger.refuteClaim(id, "batch:3");
        emit log_named_uint("refuteClaim", g - gasleft());
        g = gasleft();
        vm.prank(publisher);
        ledger.escalateClaim{value: FEE}(id);
        emit log_named_uint("escalateClaim", g - gasleft());
        vm.warp(vm.getBlockTimestamp() + DELAY);
        g = gasleft();
        vm.prank(arbiter);
        ledger.ruleClaim(id, _idx(1, 2, 3), 10_000, keccak256("r"), "upheld");
        emit log_named_uint("ruleClaim (3 upheld)", g - gasleft());
        g = gasleft();
        vm.prank(payer);
        ledger.recordTraining(SRC, keccak256("t"), 10, 3_000, 1, "u");
        emit log_named_uint("recordTraining", g - gasleft());
        assertLt(address(ledger).code.length, 24_577);
        emit log_named_uint("runtime size (bytes)", address(ledger).code.length);
    }
}
