// Team-specific rules shared by Travel Request and Travel Claim, in the browser and on the server.
//
// HSS follows EVERY HIV rule (Notes field, Notes required, Notes in the Excel, and the HIV
// approver signature block). Always go through followsHivRules() -- never compare a team to
// "HIV" directly -- so HIV and HSS can never drift apart. The team itself is never rewritten:
// it still shows as "HSS" in the form, the Excel, the file name and the email.

const HIV_RULE_TEAMS: readonly string[] = ["HIV", "HSS"];

/** True for HIV and for every team that must follow the same rules (currently HSS). */
export function followsHivRules(team: string): boolean {
  return HIV_RULE_TEAMS.includes(team);
}

/** Notes is shown, required, and printed in the Excel for MAL and for the HIV-rule teams. */
export function teamUsesNotes(team: string): boolean {
  return team === "MAL" || followsHivRules(team);
}
