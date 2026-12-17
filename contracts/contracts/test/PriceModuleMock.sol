// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {PriceModule} from "../PriceModule.sol";

/// @dev Kept for the deploy scripts and tests that name it: the PriceModule itself.
contract PriceModuleMock is PriceModule {
    constructor(address owner_, address keeper_) PriceModule(owner_, keeper_) {}
}
