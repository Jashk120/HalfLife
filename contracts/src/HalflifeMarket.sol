// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title HalflifeMarket
/// @notice A minimal parimutuel prediction market used by the Halflife Sentinel agent.
/// @dev Stakes are native HBAR (`msg.value`). Payouts are pull-based: after the creator
///      resolves a market, winners call `claim`. The contract intentionally has no
///      upgradeability, no oracle and no fee so the demo's accounting is auditable.
contract HalflifeMarket {
    struct Market {
        address creator;
        uint64 createdAt;
        uint64 closeAt;
        bool resolved;
        bool yesWins;
        uint256 yesPool;
        uint256 noPool;
        string question;
    }

    struct Position {
        uint256 yes;
        uint256 no;
        bool claimed;
    }

    /// @notice Minimum stake accepted for a position, in the chain's native unit.
    /// @dev On Hedera `msg.value` is tinybars (8 decimals), so deploy with 100_000.
    uint256 public immutable MIN_BET;

    uint256 public marketCount;

    constructor(uint256 minBet) {
        MIN_BET = minBet;
    }

    mapping(uint256 => Market) private _markets;
    mapping(uint256 => mapping(address => Position)) private _positions;

    event MarketCreated(uint256 indexed marketId, address indexed creator, string question, uint64 closeAt);
    event PositionOpened(
        uint256 indexed marketId,
        address indexed trader,
        bool yes,
        uint256 amount,
        uint256 yesPool,
        uint256 noPool
    );
    event MarketResolved(uint256 indexed marketId, bool yesWins, uint256 yesPool, uint256 noPool);
    event Claimed(uint256 indexed marketId, address indexed trader, uint256 amount);

    error MarketMissing(uint256 marketId);
    error MarketClosed(uint256 marketId);
    error MarketAlreadyResolved(uint256 marketId);
    error MarketNotClosed(uint256 marketId);
    error NotCreator(uint256 marketId);
    error BetTooSmall(uint256 amount);
    error NothingToClaim(uint256 marketId, address trader);
    error AlreadyClaimed(uint256 marketId, address trader);
    error EmptyQuestion();
    error CloseInPast(uint64 closeAt);
    error TransferFailed();

    /// @notice Create a binary market. The creator is the resolver.
    function createMarket(string calldata question, uint64 closeAt) external returns (uint256 marketId) {
        if (bytes(question).length == 0) revert EmptyQuestion();
        if (closeAt <= block.timestamp) revert CloseInPast(closeAt);

        marketId = ++marketCount;
        _markets[marketId] = Market({
            creator: msg.sender,
            createdAt: uint64(block.timestamp),
            closeAt: closeAt,
            resolved: false,
            yesWins: false,
            yesPool: 0,
            noPool: 0,
            question: question
        });

        emit MarketCreated(marketId, msg.sender, question, closeAt);
    }

    /// @notice Stake on YES. One wei staked buys one wei of winning-side share.
    function buyYes(uint256 marketId) external payable {
        _buy(marketId, true);
    }

    /// @notice Stake on NO.
    function buyNo(uint256 marketId) external payable {
        _buy(marketId, false);
    }

    function _buy(uint256 marketId, bool yes) private {
        Market storage market = _markets[marketId];
        if (market.creator == address(0)) revert MarketMissing(marketId);
        if (market.resolved) revert MarketAlreadyResolved(marketId);
        if (block.timestamp >= market.closeAt) revert MarketClosed(marketId);
        if (msg.value < MIN_BET) revert BetTooSmall(msg.value);

        Position storage position = _positions[marketId][msg.sender];
        if (yes) {
            position.yes += msg.value;
            market.yesPool += msg.value;
        } else {
            position.no += msg.value;
            market.noPool += msg.value;
        }

        emit PositionOpened(marketId, msg.sender, yes, msg.value, market.yesPool, market.noPool);
    }

    /// @notice Resolve a closed market. Only the creator may resolve, and only once.
    function resolve(uint256 marketId, bool yesWins) external {
        Market storage market = _markets[marketId];
        if (market.creator == address(0)) revert MarketMissing(marketId);
        if (msg.sender != market.creator) revert NotCreator(marketId);
        if (market.resolved) revert MarketAlreadyResolved(marketId);
        if (block.timestamp < market.closeAt) revert MarketNotClosed(marketId);

        market.resolved = true;
        market.yesWins = yesWins;
        emit MarketResolved(marketId, yesWins, market.yesPool, market.noPool);
    }

    /// @notice Pull the payout for a resolved market. Safe to call once per position.
    function claim(uint256 marketId) external {
        Market storage market = _markets[marketId];
        if (market.creator == address(0)) revert MarketMissing(marketId);
        if (!market.resolved) revert MarketNotClosed(marketId);

        Position storage position = _positions[marketId][msg.sender];
        if (position.claimed) revert AlreadyClaimed(marketId, msg.sender);

        uint256 stake = position.yes + position.no;
        if (stake == 0) revert NothingToClaim(marketId, msg.sender);

        uint256 winningStake = market.yesWins ? position.yes : position.no;
        uint256 winningPool = market.yesWins ? market.yesPool : market.noPool;
        uint256 totalPool = market.yesPool + market.noPool;

        uint256 payout;
        if (winningPool == 0) {
            // Nobody backed the winning side: refund every staker their own stake.
            payout = stake;
        } else if (winningStake == 0) {
            revert NothingToClaim(marketId, msg.sender);
        } else {
            payout = (winningStake * totalPool) / winningPool;
        }

        // Effects before interaction.
        position.claimed = true;

        if (payout > 0) {
            (bool ok, ) = payable(msg.sender).call{ value: payout }("");
            if (!ok) revert TransferFailed();
        }

        emit Claimed(marketId, msg.sender, payout);
    }

    // --- views ---------------------------------------------------------------

    function getMarket(uint256 marketId)
        external
        view
        returns (
            address creator,
            uint64 createdAt,
            uint64 closeAt,
            bool resolved,
            bool yesWins,
            uint256 yesPool,
            uint256 noPool,
            string memory question
        )
    {
        Market storage market = _markets[marketId];
        if (market.creator == address(0)) revert MarketMissing(marketId);
        return (
            market.creator,
            market.createdAt,
            market.closeAt,
            market.resolved,
            market.yesWins,
            market.yesPool,
            market.noPool,
            market.question
        );
    }

    function getPosition(uint256 marketId, address trader)
        external
        view
        returns (uint256 yes, uint256 no, bool claimed)
    {
        Position storage position = _positions[marketId][trader];
        return (position.yes, position.no, position.claimed);
    }

    /// @notice Implied YES probability in basis points (0-10000). 5000 = even.
    function impliedYesBps(uint256 marketId) external view returns (uint256) {
        Market storage market = _markets[marketId];
        uint256 total = market.yesPool + market.noPool;
        if (total == 0) return 5000;
        return (market.yesPool * 10_000) / total;
    }

    /// @notice Amount the trader would receive if the market resolved now and they held the winning side.
    function previewPayout(uint256 marketId, address trader) external view returns (uint256) {
        Market storage market = _markets[marketId];
        Position storage position = _positions[marketId][trader];
        uint256 winningStake = market.yesWins ? position.yes : position.no;
        uint256 winningPool = market.yesWins ? market.yesPool : market.noPool;
        if (winningStake == 0) return 0;
        if (winningPool == 0) return position.yes + position.no;
        return (winningStake * (market.yesPool + market.noPool)) / winningPool;
    }
}
