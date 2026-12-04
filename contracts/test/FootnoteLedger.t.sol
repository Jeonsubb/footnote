// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "forge-std/Test.sol";
import {FootnoteLedger} from "../src/FootnoteLedger.sol";
import {TestUSDC} from "../src/TestUSDC.sol";

contract FootnoteLedgerTest is Test {
    FootnoteLedger ledger;
    bytes32 constant SRC = keccak256("blog.example");
    address publisher = address(0xA11CE);
    address payTo = address(0xB0B);
    address payer = address(0xCAFE);
    address stranger = address(0xDEAD);

    bytes32[4] textHashes;
    bytes32[4] leaves;
    bytes32 root;

    function _pair(bytes32 a, bytes32 b) internal pure returns (bytes32) {
        return a < b ? keccak256(abi.encode(a, b)) : keccak256(abi.encode(b, a));
    }

    uint256 constant BOND = 0.01 ether;

    function setUp() public {
        ledger = new FootnoteLedger(BOND, address(0), 0, 0);
        vm.deal(publisher, 10 ether);
        for (uint32 i = 0; i < 4; i++) {
            textHashes[i] = keccak256(abi.encodePacked("passage ", i));
            leaves[i] = ledger.leafOf(SRC, i, textHashes[i]);
        }
        root = _pair(_pair(leaves[0], leaves[1]), _pair(leaves[2], leaves[3]));
        vm.prank(publisher);
        ledger.registerSource{value: BOND}(SRC, payTo, 10_000, 5_000, 0, root, 4, "https://blog.example/terms.json");
    }

    function _proof(uint32 i) internal view returns (bytes32[] memory p) {
        p = new bytes32[](2);
        if (i == 0) (p[0], p[1]) = (leaves[1], _pair(leaves[2], leaves[3]));
        if (i == 1) (p[0], p[1]) = (leaves[0], _pair(leaves[2], leaves[3]));
        if (i == 2) (p[0], p[1]) = (leaves[3], _pair(leaves[0], leaves[1]));
        if (i == 3) (p[0], p[1]) = (leaves[2], _pair(leaves[0], leaves[1]));
    }

    function _record(bytes32 answerId, uint32 a, uint32 b) internal returns (uint128) {
        FootnoteLedger.Citation[] memory cs = new FootnoteLedger.Citation[](2);
        cs[0] = FootnoteLedger.Citation(a, textHashes[a], _proof(a));
        cs[1] = FootnoteLedger.Citation(b, textHashes[b], _proof(b));
        vm.prank(payer);
        return ledger.recordCitations(answerId, SRC, cs, 10_000, 1);
    }

    function test_register_and_read() public view {
        FootnoteLedger.Source memory s = ledger.getSource(SRC);
        assertEq(s.owner, publisher);
        assertEq(s.payTo, payTo);
        assertEq(s.pricePerCitation, 10_000);
        assertEq(s.pricePerRead, 5_000);
        assertEq(s.version, 1);
        assertTrue(s.active);
        assertFalse(s.retired);
        assertEq(s.bond, BOND);
        assertEq(address(ledger).balance, BOND);
        assertEq(ledger.sourceCount(), 1);
    }

    function test_register_twice_reverts() public {
        vm.expectRevert(FootnoteLedger.SourceExists.selector);
        ledger.registerSource{value: BOND}(SRC, payTo, 1, 0, 0, root, 4, "");
    }

    function test_record_counts_proven_citations() public {
        uint128 amount = _record(keccak256("answer-1"), 0, 3);
        assertEq(amount, 20_000);
        FootnoteLedger.Tab memory t = ledger.tabOf(payer, SRC);
        assertEq(t.due, 20_000);
        assertEq(t.citations, 2);
        assertTrue(ledger.isCited(payer, keccak256("answer-1"), SRC, 0));
        assertFalse(ledger.isCited(payer, keccak256("answer-1"), SRC, 1));
        assertFalse(ledger.isCited(stranger, keccak256("answer-1"), SRC, 0));
    }

    function test_wrong_text_hash_reverts() public {
        FootnoteLedger.Citation[] memory cs = new FootnoteLedger.Citation[](1);
        cs[0] = FootnoteLedger.Citation(1, keccak256("a passage that is not in the source"), _proof(1));
        vm.prank(payer);
        vm.expectRevert(abi.encodeWithSelector(FootnoteLedger.BadProof.selector, uint32(1)));
        ledger.recordCitations(keccak256("a"), SRC, cs, 10_000, 1);
    }

    function test_same_passage_not_counted_twice_per_answer() public {
        _record(keccak256("a"), 0, 1);
        FootnoteLedger.Citation[] memory cs = new FootnoteLedger.Citation[](1);
        cs[0] = FootnoteLedger.Citation(1, textHashes[1], _proof(1));
        vm.prank(payer);
        vm.expectRevert(abi.encodeWithSelector(FootnoteLedger.AlreadyCited.selector, uint32(1)));
        ledger.recordCitations(keccak256("a"), SRC, cs, 10_000, 1);
    }

    function test_stranger_recording_under_the_same_answer_id_does_not_block_the_payer() public {
        // v1: whoever recorded under an answer id first owned it, so a stranger could block the real payer
        FootnoteLedger.Citation[] memory cs = new FootnoteLedger.Citation[](1);
        cs[0] = FootnoteLedger.Citation(0, textHashes[0], _proof(0));
        vm.prank(stranger);
        ledger.recordCitations(keccak256("a"), SRC, cs, 10_000, 1);
        _record(keccak256("a"), 0, 1); // same id, same passage 0: still counts for the payer
        assertEq(ledger.tabOf(payer, SRC).due, 20_000);
        assertEq(ledger.tabOf(stranger, SRC).due, 10_000); // the stranger only made its own debt
        assertTrue(ledger.isCited(payer, keccak256("a"), SRC, 1));
        assertFalse(ledger.isCited(stranger, keccak256("a"), SRC, 1));
    }

    function test_report_then_confirm_moves_due_to_paid() public {
        _record(keccak256("a"), 0, 1);
        _record(keccak256("b"), 2, 3);
        vm.prank(payer);
        uint256 id = ledger.reportPayment(SRC, 40_000, keccak256("PAY-1"), bytes32(uint256(0x1234)), 133);
        FootnoteLedger.Tab memory t = ledger.tabOf(payer, SRC);
        assertEq(t.due, 40_000);
        assertEq(t.reported, 40_000);

        vm.prank(stranger);
        vm.expectRevert(FootnoteLedger.NotSourceOwner.selector);
        ledger.confirmPayment(id);

        vm.prank(payTo);
        ledger.confirmPayment(id);
        t = ledger.tabOf(payer, SRC);
        assertEq(t.due, 0);
        assertEq(t.reported, 0);
        assertEq(t.paid, 40_000);
        assertEq(uint8(ledger.getSettlement(id).status), uint8(FootnoteLedger.Status.Confirmed));
    }

    function test_cannot_report_more_than_due_or_reuse_payment_id() public {
        _record(keccak256("a"), 0, 1);
        vm.startPrank(payer);
        vm.expectRevert(FootnoteLedger.ExceedsDue.selector);
        ledger.reportPayment(SRC, 20_001, keccak256("PAY-1"), bytes32(0), 133);
        ledger.reportPayment(SRC, 10_000, keccak256("PAY-1"), bytes32(0), 133);
        vm.expectRevert(FootnoteLedger.PaymentIdUsed.selector);
        ledger.reportPayment(SRC, 10_000, keccak256("PAY-1"), bytes32(0), 133);
        vm.expectRevert(FootnoteLedger.ExceedsDue.selector);
        ledger.reportPayment(SRC, 10_001, keccak256("PAY-2"), bytes32(0), 133);
        vm.stopPrank();
    }

    function test_reject_frees_the_reported_amount() public {
        _record(keccak256("a"), 0, 1);
        vm.prank(payer);
        uint256 id = ledger.reportPayment(SRC, 20_000, keccak256("PAY-X"), bytes32(0), 133);
        vm.prank(publisher);
        ledger.rejectPayment(id, "no such payment at the gateway");
        FootnoteLedger.Tab memory t = ledger.tabOf(payer, SRC);
        assertEq(t.due, 20_000);
        assertEq(t.reported, 0);
        assertEq(t.paid, 0);
        vm.prank(publisher);
        vm.expectRevert(FootnoteLedger.BadStatus.selector);
        ledger.confirmPayment(id);
    }

    function test_update_root_bumps_version_and_old_proofs_fail() public {
        bytes32 newRoot = keccak256("new content");
        vm.prank(publisher);
        ledger.updateSource(SRC, payTo, 25_000, 5_000, 0, newRoot, 4, true, "");
        assertEq(ledger.getSource(SRC).version, 2);
        FootnoteLedger.Citation[] memory cs = new FootnoteLedger.Citation[](1);
        cs[0] = FootnoteLedger.Citation(0, textHashes[0], _proof(0));
        vm.prank(payer);
        vm.expectRevert(FootnoteLedger.TermsChanged.selector);
        ledger.recordCitations(keccak256("a"), SRC, cs, 10_000, 1); // the payer still expects the old price and version
        vm.prank(payer);
        vm.expectRevert(abi.encodeWithSelector(FootnoteLedger.BadProof.selector, uint32(0)));
        ledger.recordCitations(keccak256("a"), SRC, cs, 25_000, 2);
    }

    function test_price_raised_before_the_record_lands_reverts() public {
        vm.prank(publisher);
        ledger.updateSource(SRC, payTo, 1_000_000, 5_000, 0, root, 4, true, ""); // same content, 100x the price
        FootnoteLedger.Citation[] memory cs = new FootnoteLedger.Citation[](1);
        cs[0] = FootnoteLedger.Citation(0, textHashes[0], _proof(0));
        vm.prank(payer);
        vm.expectRevert(FootnoteLedger.TermsChanged.selector);
        ledger.recordCitations(keccak256("a"), SRC, cs, 10_000, 1);
        assertEq(ledger.tabOf(payer, SRC).due, 0);
    }

    function test_someone_else_cannot_use_up_a_payment_id() public {
        _record(keccak256("a"), 0, 1);
        // a stranger with its own tab reports the same HSP payment id first
        FootnoteLedger.Citation[] memory cs = new FootnoteLedger.Citation[](1);
        cs[0] = FootnoteLedger.Citation(2, textHashes[2], _proof(2));
        vm.startPrank(stranger);
        ledger.recordCitations(keccak256("theirs"), SRC, cs, 10_000, 1);
        ledger.reportPayment(SRC, 10_000, keccak256("PAY-1"), bytes32(0), 133);
        vm.stopPrank();
        vm.prank(payer);
        uint256 id = ledger.reportPayment(SRC, 20_000, keccak256("PAY-1"), bytes32(uint256(1)), 133);
        assertEq(ledger.getSettlement(id).payer, payer);
        assertTrue(ledger.hspPaymentUsed(ledger.paymentKey(payer, SRC, keccak256("PAY-1"))));
    }

    function test_publisher_can_take_back_a_wrong_rejection() public {
        _record(keccak256("a"), 0, 1);
        vm.prank(payer);
        uint256 id = ledger.reportPayment(SRC, 20_000, keccak256("PAY-R"), bytes32(uint256(7)), 133);
        vm.prank(publisher);
        ledger.rejectPayment(id, "could not see the transfer");
        vm.prank(stranger);
        vm.expectRevert(FootnoteLedger.NotSourceOwner.selector);
        ledger.reinstatePayment(id);
        vm.prank(publisher);
        ledger.reinstatePayment(id);
        FootnoteLedger.Tab memory t = ledger.tabOf(payer, SRC);
        assertEq(t.due, 0);
        assertEq(t.reported, 0);
        assertEq(t.paid, 20_000);
        assertEq(uint8(ledger.getSettlement(id).status), uint8(FootnoteLedger.Status.Confirmed));
        vm.prank(publisher);
        vm.expectRevert(FootnoteLedger.BadStatus.selector);
        ledger.reinstatePayment(id);
    }

    function test_inactive_source_cannot_be_cited() public {
        vm.prank(publisher);
        ledger.updateSource(SRC, payTo, 10_000, 5_000, 0, root, 4, false, "");
        FootnoteLedger.Citation[] memory cs = new FootnoteLedger.Citation[](1);
        cs[0] = FootnoteLedger.Citation(0, textHashes[0], _proof(0));
        vm.prank(payer);
        vm.expectRevert(FootnoteLedger.Inactive.selector);
        ledger.recordCitations(keccak256("a"), SRC, cs, 10_000, 1);
    }

    function test_usdc_transfer_with_authorization() public {
        TestUSDC usdc = new TestUSDC();
        (address from, uint256 pk) = makeAddrAndKey("payer");
        usdc.mint(from, 5e6);
        bytes32 nonce = keccak256("n1");
        bytes32 structHash = keccak256(
            abi.encode(usdc.TRANSFER_WITH_AUTHORIZATION_TYPEHASH(), from, payTo, uint256(1e6), uint256(0), uint256(block.timestamp + 600), nonce)
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", usdc.DOMAIN_SEPARATOR(), structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        usdc.transferWithAuthorization(from, payTo, 1e6, 0, block.timestamp + 600, nonce, v, r, s);
        assertEq(usdc.balanceOf(payTo), 1e6);
        vm.expectRevert(bytes("authorization used"));
        usdc.transferWithAuthorization(from, payTo, 1e6, 0, block.timestamp + 600, nonce, v, r, s);
    }
}
