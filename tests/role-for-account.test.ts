import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import test from "node:test";
import { canManageAccess, roleForAccount } from "../lib/roles";
import { ecosystemDecisionMessage } from "../shared/ecosystem-authority.mjs";

const keys = generateKeyPairSync("ed25519");

for (const [actions, expected] of [
  [["project.admin"], "admin"],
  [["role.super-admin"], "super_admin"],
  [["project.admin", "role.super-admin"], "super_admin"],
  [["role.editor", "project.admin"], "admin"],
  [["role.admin"], "admin"],
  [["role.editor"], "editor"],
  [["role.moderator"], "moderator"],
  [[], "member"],
  ["unavailable", "member"],
  ["unenrolled", "super_admin"],
] as const) {
  test(`roleForAccount maps ${JSON.stringify(actions)} to ${expected}`, async (t) => {
    const state = globalThis as { newsPool?: unknown };
    const previousPool = state.newsPool;
    const env = process.env;
    t.after(() => {
      state.newsPool = previousPool;
      process.env = env;
    });
    process.env = {
      ...env,
      DATABASE_URL: "postgresql://unused",
      ROLES_ECOSYSTEM_REQUEST_PRIVATE_KEY: keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      ROLES_ECOSYSTEM_DECISION_PUBLIC_KEY: keys.publicKey.export({ type: "spki", format: "pem" }).toString(),
    };

    // A legacy Superadmin grant must be consulted only after explicit non-enrollment.
    let grantReads = 0;
    state.newsPool = {
      async query(sql: string) {
        if (sql.includes("news_role_grants")) {
          grantReads++;
          return { rows: [{ role: "super_admin" }] };
        }
        return { rows: [] };
      },
    };
    const fetchDecision = t.mock.method(globalThis, "fetch", async (_url: unknown, init?: RequestInit) => {
      if (actions === "unavailable") throw new Error("Roles unavailable");
      const { request } = JSON.parse(String(init?.body));
      const enrolled = actions !== "unenrolled";
      const decision = {
        version: 1,
        issuer: "https://roles.bittrees.org",
        audience: request.source,
        request,
        authoritative: enrolled,
        enrolled,
        actions: enrolled ? actions : [],
        checkedAt: request.issuedAt,
        expiresAt: request.issuedAt + 5000,
        requiresPrivateOwnership: true,
      };
      const signature = sign(null, Buffer.from(ecosystemDecisionMessage(decision)), keys.privateKey);
      return Response.json({ decision, signature: signature.toString("base64") });
    });

    const role = await roleForAccount("test-account");
    assert.equal(fetchDecision.mock.callCount(), 1);
    assert.equal(grantReads, actions === "unenrolled" ? 1 : 0);
    assert.equal(role, expected);
    assert.equal(canManageAccess(role), expected === "super_admin");
  });
}
