// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {OwnerTimelock} from "../../OwnerTimelock.sol";
import {EquatorOTC} from "../../EquatorOTC.sol";

// Used only by scripts/prod-rehearsal.js, never deployed for real. From the review of plan version 4: a constructor
// can write state that the deployed code does not show. These two have the functions of the genuine contracts and a
// constructor that writes something more; the rehearsal deploys them with the genuine metadata hash spliced in and
// expects production-check.js to refuse the deployment.

/// @dev OwnerTimelock with two more instant rules: listing a priced token and a Pool market.
contract WideTimelock is OwnerTimelock {
    constructor(address owner_, address prices_, address pool_, address credit_, address otc_)
        OwnerTimelock(owner_, prices_, pool_, credit_, otc_)
    {
        _rule(prices_, "configureToken(address,(bool,bool,uint8,uint16,address,uint32))", ALWAYS);
        _rule(pool_, "setMarket(address,uint16,uint16,uint16,uint16,uint16,uint256)", ALWAYS);
    }
}

/// @dev EquatorOTC with a claim written for the deployer at construction.
contract PlantedOTC is EquatorOTC {
    constructor(address owner_) EquatorOTC(owner_) {
        claimable[owner_][0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65] = 1_000_000e6;
    }
}
