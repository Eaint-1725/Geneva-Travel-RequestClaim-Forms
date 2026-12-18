import { followsHivRules } from "./team-rules";

// Team -> lines printed beneath the dotted approver signature line on the export.
const APPROVER_BLOCKS: Record<string, string[]> = {
  EPI: ["Team Leader (WHO - EPI)"],
  MAL: ["Dr. Deyer Gopinath", "Medical Officer", "Malaria Team"],
  // Also used for HSS -- see followsHivRules. Exact spelling: "Mangadan" and "Konath".
  HIV: ["Medical Officer", "Dr Nabeel Mangadan Konath"],
};

const DEFAULT_APPROVER_BLOCK = ["Team Leader"];

/** Lines to print beneath the approver's dotted signature line, stacked top to bottom. */
export function getApproverBlock(team: string): string[] {
  return APPROVER_BLOCKS[followsHivRules(team) ? "HIV" : team] ?? DEFAULT_APPROVER_BLOCK;
}

// Teams whose Travel CLAIM Excel has no approver block at all (no dotted line, no lines). Their
// Travel Request Excel still prints the normal block from getApproverBlock().
const CLAIM_TEAMS_WITHOUT_APPROVER = new Set(["MAL"]);

/** The approver block for the Travel Claim Excel, or null when the claim has no approver block
 * (MAL: claim-only exception; the MAL block above is unchanged and still used on the Request). */
export function getClaimApproverBlock(team: string): string[] | null {
  return CLAIM_TEAMS_WITHOUT_APPROVER.has(team) ? null : getApproverBlock(team);
}
