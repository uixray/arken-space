import type { FastifyInstance } from "fastify";
import { timingSafeEqual } from "node:crypto";
import { and, eq, isNotNull, isNull, ne, type SQL } from "drizzle-orm";
import { campaignArchiveState, campaigns, memberships, users } from "@arken/db";
import { z } from "zod";
import { authFromSessionToken } from "./auth.js";
import { hashToken } from "./security.js";
import { env } from "./env.js";
import {
  listEditorHistory,
  postgresEditorTransaction,
} from "./editor-change-postgres.js";
import { registerEditorChangeRoutes } from "./editor-change-routes.js";
import {
  editorTargets,
  editorCreationValues,
  searchEditorTargets,
  validEditorPatch,
} from "./editor-change-targets.js";

type Database = ReturnType<typeof import("@arken/db").createDatabase>["db"];

const codexAccessSchema = z.object({
  userId: z.string().uuid(),
  excludedCampaignId: z.string().uuid(),
  tokenHash: z.string().regex(/^[0-9a-f]{64}$/),
});

function matchesToken(authorization: string, tokenHash: string | undefined) {
  return (
    !!tokenHash &&
    /^[0-9a-f]{64}$/.test(tokenHash) &&
    /^Bearer [a-zA-Z0-9_-]{40,128}$/.test(authorization) &&
    timingSafeEqual(
      Buffer.from(tokenHash, "hex"),
      Buffer.from(hashToken(authorization.slice(7)), "hex"),
    )
  );
}

export function registerBrowserEditor(
  app: FastifyInstance,
  db: Database,
  onConfirmed?: Parameters<typeof registerEditorChangeRoutes>[1]["onConfirmed"],
) {
  const campaignId = process.env.ARKEN_EDITOR_PILOT_CAMPAIGN_ID;
  const tokenHash = process.env.ARKEN_EDITOR_PILOT_TOKEN_HASH;
  const membershipId = process.env.ARKEN_EDITOR_PILOT_MEMBERSHIP_ID;
  const codexSettings = {
    userId: process.env.ARKEN_EDITOR_CODEX_USER_ID,
    excludedCampaignId: process.env.ARKEN_EDITOR_CODEX_EXCLUDED_CAMPAIGN_ID,
    tokenHash: process.env.ARKEN_EDITOR_CODEX_TOKEN_HASH,
  };
  const codex = Object.values(codexSettings).some(Boolean)
    ? codexAccessSchema.parse(codexSettings)
    : undefined;
  if (codex && codex.tokenHash === tokenHash)
    throw new Error("The Codex and legacy editor tokens must be distinct");
  if (!campaignId && !codex) return;
  const origin = new URL(env.WEB_ORIGIN).origin;

  function findActiveMasters(scope: SQL | undefined) {
    return db
      .select({
        membershipId: memberships.id,
        campaignId: memberships.campaignId,
        role: memberships.role,
        displayName: memberships.displayName,
        name: campaigns.name,
      })
      .from(memberships)
      .innerJoin(campaigns, eq(campaigns.id, memberships.campaignId))
      .innerJoin(users, eq(users.id, memberships.userId))
      .leftJoin(
        campaignArchiveState,
        eq(campaignArchiveState.campaignId, memberships.campaignId),
      )
      .where(
        and(
          scope,
          eq(memberships.role, "GM"),
          isNull(memberships.accessRevokedAt),
          eq(users.identityKind, "HOSTED"),
          isNotNull(users.hostedApprovedAt),
          eq(users.passwordChangeRequired, false),
          isNull(users.disabledAt),
          isNull(campaignArchiveState.archivedAt),
        ),
      );
  }

  const codexScope = codex
    ? and(
        eq(users.id, codex.userId),
        ne(memberships.campaignId, codex.excludedCampaignId),
      )
    : undefined;

  app.get("/api/editor/campaigns", async (request, reply) => {
    if (
      !codexScope ||
      !matchesToken(request.headers.authorization ?? "", codex?.tokenHash)
    )
      return reply.code(403).send({ error: "EDITOR_ACCESS_DENIED" });

    const rows = await findActiveMasters(codexScope);
    return reply
      .header("cache-control", "no-store")
      .send(
        rows
          .map(({ campaignId, name }) => ({ id: campaignId, name }))
          .sort((a, b) => a.name.localeCompare(b.name, "ru")),
      );
  });

  registerEditorChangeRoutes(app, {
    approvalOrigin: new URL(env.PUBLIC_URL).origin,
    async authorize(request, capability) {
      const authorization = request.headers.authorization;
      if (authorization) {
        if (capability !== "prepare") return null;
        if (codexScope && matchesToken(authorization, codex?.tokenHash)) {
          const selected = z
            .string()
            .uuid()
            .safeParse(request.headers["x-arken-campaign-id"]);
          if (!selected.success) return null;
          const [actor] = await findActiveMasters(
            and(codexScope, eq(memberships.campaignId, selected.data)),
          );
          return actor ?? null;
        }
        if (
          !campaignId ||
          !membershipId ||
          !matchesToken(authorization, tokenHash)
        )
          return null;
        const [actor] = await findActiveMasters(
          and(
            eq(memberships.campaignId, campaignId),
            eq(memberships.id, membershipId),
          ),
        );
        return actor ?? null;
      }
      if (request.method !== "GET" && request.headers.origin !== origin)
        return null;
      if (
        capability === "confirm" &&
        request.headers["x-arken-editor-confirm"] !== "explicit"
      )
        return null;
      const actor = await authFromSessionToken(
        db,
        request.cookies[env.SESSION_COOKIE_NAME] ?? null,
      );
      if (
        actor?.role !== "GM" ||
        (request.method !== "GET" &&
          request.headers["x-arken-campaign-id"] !== actor.campaignId)
      )
        return null;
      if (actor.campaignId === campaignId) return actor;
      if (!codexScope || actor.authSource !== "ACCOUNT") return null;
      const [codexActor] = await findActiveMasters(
        and(codexScope, eq(memberships.id, actor.membershipId)),
      );
      return codexActor ?? null;
    },
    transaction(actor, run) {
      return db.transaction((tx) =>
        run(postgresEditorTransaction(tx, editorTargets(tx, actor))),
      );
    },
    validate: validEditorPatch,
    validateCreation: editorCreationValues,
    onConfirmed,
    history: (actor, target) =>
      listEditorHistory(db, actor.campaignId, target, actor.membershipId),
    search: (actor, kind, query) =>
      searchEditorTargets(db, actor.campaignId, kind, query),
  });
}
