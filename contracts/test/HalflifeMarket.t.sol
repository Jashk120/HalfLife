// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Test } from "forge-std/Test.sol";
import { HalflifeMarket } from "../src/HalflifeMarket.sol";

contract HalflifeMarketTest is Test {
    HalflifeMarket internal market;

    address internal alice = address(0xA11CE);
    address internal bob = address(0xB0B);
    address internal carol = address(0xCA201);

    function setUp() public {
        market = new HalflifeMarket(0.001 ether);
        vm.deal(alice, 100 ether);
        vm.deal(bob, 100 ether);
        vm.deal(carol, 100 ether);
        vm.warp(1_800_000_000);
    }

    function _create(uint64 closeAt) internal returns (uint256 id) {
        vm.prank(alice);
        id = market.createMarket("Will ETH close higher?", closeAt);
    }

    function testCreateMarket() public {
        uint64 closeAt = uint64(block.timestamp + 1 hours);
        uint256 id = _create(closeAt);
        assertEq(id, 1);
        assertEq(market.marketCount(), 1);

        (address creator, uint64 createdAt, uint64 marketClose, bool resolved, bool yesWins, uint256 yesPool, uint256 noPool, string memory question) =
            market.getMarket(id);
        assertEq(creator, alice);
        assertEq(createdAt, block.timestamp);
        assertEq(marketClose, closeAt);
        assertEq(resolved, false);
        assertEq(yesWins, false);
        assertEq(yesPool, 0);
        assertEq(noPool, 0);
        assertEq(question, "Will ETH close higher?");
        assertEq(market.impliedYesBps(id), 5000);
    }

    function testCreateRejectsEmptyQuestionAndPastClose() public {
        vm.startPrank(alice);
        vm.expectRevert(HalflifeMarket.EmptyQuestion.selector);
        market.createMarket("", uint64(block.timestamp + 1 hours));

        vm.expectRevert(abi.encodeWithSelector(HalflifeMarket.CloseInPast.selector, block.timestamp));
        market.createMarket("q", uint64(block.timestamp));
        vm.stopPrank();
    }

    function testBuyAndResolveParimutuel() public {
        uint256 id = _create(uint64(block.timestamp + 1 hours));

        vm.prank(alice);
        market.buyYes{ value: 2 ether }(id);
        vm.prank(bob);
        market.buyNo{ value: 1 ether }(id);
        vm.prank(carol);
        market.buyNo{ value: 1 ether }(id);

        assertEq(market.impliedYesBps(id), 5000);

        vm.warp(block.timestamp + 2 hours);
        vm.prank(alice);
        market.resolve(id, true);

        // Alice staked 2 of a 4 pool and is the only winner.
        assertEq(market.previewPayout(id, alice), 4 ether);
        assertEq(market.previewPayout(id, bob), 0);

        vm.prank(alice);
        market.claim(id);
        assertEq(alice.balance, 102 ether);

        vm.expectRevert(abi.encodeWithSelector(HalflifeMarket.NothingToClaim.selector, id, bob));
        vm.prank(bob);
        market.claim(id);
    }

    function testLoserCannotClaimAndWinnerCannotDoubleClaim() public {
        uint256 id = _create(uint64(block.timestamp + 1 hours));
        vm.prank(alice);
        market.buyYes{ value: 1 ether }(id);
        vm.prank(bob);
        market.buyNo{ value: 3 ether }(id);
        vm.warp(block.timestamp + 2 hours);
        vm.prank(alice);
        market.resolve(id, false);

        vm.expectRevert(abi.encodeWithSelector(HalflifeMarket.NothingToClaim.selector, id, alice));
        vm.prank(alice);
        market.claim(id);

        vm.prank(bob);
        market.claim(id);
        assertEq(bob.balance, 101 ether); // 100 - 3 + 4

        vm.expectRevert(abi.encodeWithSelector(HalflifeMarket.AlreadyClaimed.selector, id, bob));
        vm.prank(bob);
        market.claim(id);
    }

    function testRefundWhenWinningSideIsEmpty() public {
        uint256 id = _create(uint64(block.timestamp + 1 hours));
        vm.prank(bob);
        market.buyNo{ value: 1 ether }(id);
        vm.warp(block.timestamp + 2 hours);
        vm.prank(alice);
        market.resolve(id, true);

        // YES pool is empty; every staker is refunded.
        vm.prank(bob);
        market.claim(id);
        assertEq(bob.balance, 100 ether);
    }

    function testGuards() public {
        uint256 id = _create(uint64(block.timestamp + 1 hours));

        vm.expectRevert(abi.encodeWithSelector(HalflifeMarket.NotCreator.selector, id));
        vm.prank(bob);
        market.resolve(id, true);

        vm.expectRevert(abi.encodeWithSelector(HalflifeMarket.MarketNotClosed.selector, id));
        vm.prank(alice);
        market.resolve(id, true);

        uint256 tooSmall = market.MIN_BET() - 1;
        vm.expectRevert(abi.encodeWithSelector(HalflifeMarket.BetTooSmall.selector, tooSmall));
        vm.prank(alice);
        market.buyYes{ value: tooSmall }(id);

        vm.warp(block.timestamp + 2 hours);
        vm.expectRevert(abi.encodeWithSelector(HalflifeMarket.MarketClosed.selector, id));
        vm.prank(alice);
        market.buyYes{ value: 0.01 ether }(id);

        vm.prank(alice);
        market.resolve(id, true);
        vm.expectRevert(abi.encodeWithSelector(HalflifeMarket.MarketAlreadyResolved.selector, id));
        vm.prank(alice);
        market.resolve(id, false);
    }
}
