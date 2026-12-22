// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title KindnessPot — Weekly Kindness Pot escrow for NS Kindness Credits
/// @notice Minimal USDC escrow on Base for the Weekly Kindness Pot.
/// Anyone can contribute USDC to a week's bucket; only the owner (the
/// wallet that deployed this contract — Ben's wallet) can finalize a
/// week, which splits that week's entire bucket 50/30/20 among 1–3
/// winner addresses inside a single transaction. There is no admin
/// withdrawal, no upgradeability, and no other way for funds to move:
/// the owner can only trigger the fixed split to the winners passed
/// in, nothing else.
///
/// A weekId is the week's Monday 00:00 Asia/Almaty as a unix
/// timestamp (seconds), computed by the app.

interface IERC20 {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}

contract KindnessPot {
    /// @notice USDC on Base mainnet.
    IERC20 public constant USDC = IERC20(0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913);

    /// @notice The deployer — the only address that can finalize a week.
    address public immutable owner;

    /// @notice USDC held for each weekId (6-decimal USDC units).
    mapping(uint256 => uint256) public potBalance;

    /// @notice Whether a week has been finalized. A finalized week
    /// rejects further contributions and can never be finalized again.
    mapping(uint256 => bool) public finalized;

    event Contributed(uint256 indexed weekId, address indexed from, uint256 amount);
    event PaidOut(uint256 indexed weekId, address indexed to, uint256 amount);

    constructor() {
        owner = msg.sender;
    }

    /// @notice Pull `amount` USDC from the caller into `weekId`'s bucket.
    function contribute(uint256 weekId, uint256 amount) external {
        require(!finalized[weekId], "week already finalized");
        require(amount > 0, "amount is zero");
        require(USDC.transferFrom(msg.sender, address(this), amount), "transferFrom failed");
        potBalance[weekId] += amount;
        emit Contributed(weekId, msg.sender, amount);
    }

    /// @notice Split `weekId`'s entire bucket among 1–3 winners,
    /// 50/30/20 by weight, renormalized when fewer than 3 winners are
    /// passed (2 winners split 50:30, 1 winner takes all). Any
    /// rounding remainder goes to the first winner, so the bucket
    /// drains fully. Owner-only; each week finalizes exactly once.
    function finalize(uint256 weekId, address[] calldata winners) external {
        require(msg.sender == owner, "not owner");
        require(!finalized[weekId], "already finalized");
        require(winners.length >= 1 && winners.length <= 3, "need 1-3 winners");
        finalized[weekId] = true;

        uint256 total = potBalance[weekId];
        potBalance[weekId] = 0;

        uint256[3] memory weights = [uint256(50), uint256(30), uint256(20)];
        uint256 weightSum = 0;
        for (uint256 i = 0; i < winners.length; i++) {
            require(winners[i] != address(0), "zero winner");
            weightSum += weights[i];
        }

        uint256[] memory amounts = new uint256[](winners.length);
        uint256 rest = 0;
        for (uint256 i = 1; i < winners.length; i++) {
            amounts[i] = (total * weights[i]) / weightSum;
            rest += amounts[i];
        }
        // The first winner takes whatever rounding left behind, so
        // the week's bucket always drains to zero.
        amounts[0] = total - rest;

        for (uint256 i = 0; i < winners.length; i++) {
            if (amounts[i] > 0) {
                require(USDC.transfer(winners[i], amounts[i]), "transfer failed");
            }
            emit PaidOut(weekId, winners[i], amounts[i]);
        }
    }
}
