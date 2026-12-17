import otc from "./EquatorOTC.json";
import { parseAbi } from "viem";

export const otcAbi = otc.abi as typeof otc.abi;
export const otcBytecode = otc.bytecode as `0x${string}`;

export const erc20Abi = parseAbi([
  "function name() view returns (string)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
]);

export const whypeAbi = parseAbi(["function deposit() payable", "function withdraw(uint256)"]);
