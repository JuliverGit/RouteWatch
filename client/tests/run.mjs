// Runs the smoke tests:  npm run test:smoke            (all suites)
//                        npm run test:smoke -- roles   (only suites whose name contains "roles")
import { withStack, results } from "./harness.mjs";
import { rolesSuite } from "./roles.suite.mjs";
import { mapFocusSuite } from "./map-focus.suite.mjs";
import { notificationSessionSuite } from "./notification-session.suite.mjs";
import { lateResponseSuite } from "./late-response.suite.mjs";
import { sessionIdleSuite } from "./session-idle.suite.mjs";
import { staleDataSuite } from "./stale-data.suite.mjs";
import { crossTabSuite } from "./cross-tab.suite.mjs";
import { permissionsSuite } from "./permissions.suite.mjs";
import { deploySuite } from "./deploy.suite.mjs";
import { focusSuite } from "./focus.suite.mjs";

const SUITES = { roles: rolesSuite, "session-idle": sessionIdleSuite, "map-focus": mapFocusSuite, "notification-session": notificationSessionSuite, "late-response": lateResponseSuite, "stale-data": staleDataSuite, "cross-tab": crossTabSuite, permissions: permissionsSuite, "typing-focus": focusSuite, deploy: deploySuite }; // deploy runs last: it rotates the demo simulator tokens (and repairs them)
const filter = process.argv[2];
const chosen = Object.entries(SUITES).filter(([name]) => !filter || name.includes(filter));
if (!chosen.length) { console.error(`No suite matches "${filter}". Suites: ${Object.keys(SUITES).join(", ")}`); process.exit(2); }

let crashed = false;
try {
  await withStack(async (stack) => { for (const [, suite] of chosen) await suite(stack); });
} catch (e) { crashed = true; console.error(`\nTEST RUN ERROR: ${e.stack}`); }

const count = (s) => results.filter((r) => r.status === s).length;
console.log(`\nRESULT: ${count("PASS")} passed, ${count("FAIL")} failed, ${count("KNOWN")} known issue(s) reproduced, ${count("NOT-REPRODUCED")} known issue(s) not reproduced${crashed ? ", RUN CRASHED" : ""}`);
for (const r of results.filter((x) => x.status === "FAIL")) console.log(`  FAILED: ${r.name}${r.note ? ` (${r.note})` : ""}`);
process.exit(crashed || count("FAIL") ? 1 : 0);
