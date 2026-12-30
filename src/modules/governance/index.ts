import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { koios, koiosAll } from "../../lib/koios.js";
import {
  parseConstitution,
  proposalFilter,
  toCommitteeMemberStatus,
  toDRepStatus,
  toGovActionType,
  toGovernanceProposal,
  toVoteChoice,
  toVoterRole,
} from "../../lib/koios-governance.js";
import type {
  KoiosCommitteeInfo,
  KoiosDRepInfo,
  KoiosDRepListItem,
  KoiosProposal,
  KoiosProposalVote,
  KoiosVoterVote,
} from "../../lib/koios-governance.js";
import type { GovActionType, ProposalStatus, VoterRole } from "../../types/cardano.js";

// Gateways are tried in order; the first one to serve valid JSON wins.
// A single hardcoded gateway is a single point of failure for every
// governance tool that enriches data from CIP-100/108/119 metadata, so we
// fall back to well-known public IPFS gateways when the primary is down
// or slow.
const IPFS_GATEWAYS = [
  "https://ipfs.lidonation.com/ipfs",
  "https://ipfs.io/ipfs",
  "https://dweb.link/ipfs",
];

// CIP-100/108/119 metadata documents are content-addressed (IPFS) or, less
// commonly, plain immutable URLs — once fetched successfully they never
// change, so we cache them in memory for the life of this process instead
// of re-fetching the same DRep/proposal metadata on every tool call. The
// cache is bounded (FIFO eviction) so a long-running server can't grow
// this without limit. Only successful fetches are cached; failures are
// retried on the next call in case the outage was transient.
const CIP100_CACHE_MAX_ENTRIES = 500;
const cip100Cache = new Map<string, CipMetadataDocument>();

function cacheCip100(url: string, doc: CipMetadataDocument): void {
  if (cip100Cache.size >= CIP100_CACHE_MAX_ENTRIES) {
    const oldestKey = cip100Cache.keys().next().value;
    if (oldestKey !== undefined) cip100Cache.delete(oldestKey);
  }
  cip100Cache.set(url, doc);
}

function ok(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
}

function err(message: string) {
  return {
    content: [{ type: "text" as const, text: `Error: ${message}` }],
    isError: true,
  };
}

// ── CIP-100/108/119 metadata shapes ─────────────────────────────────────────
// These documents are arbitrary JSON-LD fetched from IPFS, so we model only
// the fields this module actually reads and keep everything else as unknown
// rather than reaching for `any`.

interface CipReference {
  "@type"?: string;
  label?: string;
  uri: string;
}

interface CipMetadataBody {
  title?: string;
  abstract?: string;
  rationale?: string;
  motivation?: string;
  givenName?: string;
  name?: string;
  motivations?: string;
  bio?: string;
  objectives?: string;
  qualifications?: string;
  paymentAddress?: string;
  references?: CipReference[];
  [key: string]: unknown;
}

interface CipMetadataDocument {
  body?: CipMetadataBody;
  [key: string]: unknown;
}

// ── IPFS helpers ─────────────────────────────────────────────────────────────

async function fetchFromGateway(endpoint: string): Promise<CipMetadataDocument | null> {
  try {
    const res = await fetch(endpoint, {
      signal: AbortSignal.timeout(5000),
      headers: { Accept: "application/json" },
    });
    if (!res.ok) return null;
    const ct = res.headers.get("content-type") ?? "";
    if (!ct.includes("json")) return null;
    return (await res.json()) as CipMetadataDocument;
  } catch {
    return null;
  }
}

async function fetchCip100(url: string | null): Promise<CipMetadataDocument | null> {
  if (!url) return null;

  const cached = cip100Cache.get(url);
  if (cached) return cached;

  if (!url.startsWith("ipfs://")) {
    const doc = await fetchFromGateway(url);
    if (doc) cacheCip100(url, doc);
    return doc;
  }

  const cid = url.slice(7);
  for (const gateway of IPFS_GATEWAYS) {
    const doc = await fetchFromGateway(`${gateway}/${cid}`);
    if (doc) {
      cacheCip100(url, doc);
      return doc;
    }
  }
  return null;
}

// Anyone can submit a proposal, and nothing on chain checks its metadata, so a
// field that should be text can hold any JSON value.
function textOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function extractProposalMeta(doc: CipMetadataDocument | null | undefined): {
  title: string | null;
  abstract: string | null;
  rationale: string | null;
  motivation: string | null;
} {
  const body = doc?.body ?? {};
  return {
    title:      textOrNull(body.title),
    abstract:   textOrNull(body.abstract),
    rationale:  textOrNull(body.rationale),
    motivation: textOrNull(body.motivation),
  };
}

// CIP-119 DRep metadata fields
function extractDRepMeta(doc: CipMetadataDocument | null | undefined): {
  name: string | null;
  bio: string | null;
  objectives: string | null;
  qualifications: string | null;
  paymentAddress: string | null;
  references: Array<{ type: string; label: string; uri: string }>;
} {
  const body = doc?.body ?? {};
  const refs: Array<{ type: string; label: string; uri: string }> = [];
  for (const r of body.references ?? []) {
    if (r?.uri) refs.push({ type: r["@type"] ?? "Link", label: r.label ?? "", uri: r.uri });
  }
  return {
    name:           body.givenName   ?? body.name ?? null,
    bio:            body.motivations ?? body.bio  ?? null,
    objectives:     body.objectives     ?? null,
    qualifications: body.qualifications ?? null,
    paymentAddress: body.paymentAddress ?? null,
    references:     refs,
  };
}

function predictOutcome(tally: { yes: number; no: number; abstain: number }): {
  prediction: "likely_to_pass" | "likely_to_fail" | "too_close_to_call" | "insufficient_data";
  confidence: "high" | "medium" | "low";
  reasoning: string;
} {
  const decisive = tally.yes + tally.no;
  if (decisive < 5) {
    return { prediction: "insufficient_data", confidence: "low", reasoning: "Not enough decisive votes to predict outcome yet." };
  }
  const yesRatio = tally.yes / decisive;
  const yesPct = Math.round(yesRatio * 100);
  if (yesRatio >= 0.67) {
    return {
      prediction: "likely_to_pass",
      confidence: decisive >= 20 ? "high" : "medium",
      reasoning: `${yesPct}% of decisive votes (yes+no) are YES. Exceeds the typical 2/3 threshold.`,
    };
  }
  if (yesRatio <= 0.33) {
    return {
      prediction: "likely_to_fail",
      confidence: decisive >= 20 ? "high" : "medium",
      reasoning: `Only ${yesPct}% of decisive votes are YES. Below the typical 1/3 minimum.`,
    };
  }
  return {
    prediction: "too_close_to_call",
    confidence: "low",
    reasoning: `YES: ${yesPct}%, NO: ${100 - yesPct}% — within the uncertain band between 33–67%.`,
  };
}

function lovelaceToAda(lovelace: string | number | null | undefined): string | null {
  if (lovelace == null) return null;
  return (Number(String(lovelace)) / 1_000_000).toFixed(0);
}

async function currentEpoch(): Promise<number> {
  const [tip] = await koios<Array<{ epoch_no: number }>>("/tip");
  if (!tip) throw new Error("No chain tip returned from Koios");
  return tip.epoch_no;
}

const VOTING_POWER_TIMEOUT_MS = 20_000;

/**
 * Current voting power of every DRep, or null if Koios fails or takes too long.
 * /drep_list has no voting power, and /drep_info would need every ID in a request
 * body that Koios limits to 1 kB. This endpoint takes about 3 s on mainnet, but
 * more than 20 s per page on preview.
 */
async function fetchVotingPowers(epoch: number): Promise<Map<string, string> | null> {
  try {
    const rows = await koiosAll<{ drep_id: string; amount: string }>(
      `/drep_voting_power_history?_epoch_no=${epoch}&order=drep_id.asc`,
      undefined,
      AbortSignal.timeout(VOTING_POWER_TIMEOUT_MS)
    );
    return new Map(rows.map((r) => [r.drep_id, r.amount]));
  } catch {
    return null;
  }
}

async function findProposal(proposalId: string): Promise<KoiosProposal<CipMetadataDocument>> {
  const [proposal] = await koios<KoiosProposal<CipMetadataDocument>[]>(
    `/proposal_list?${proposalFilter(proposalId)}`
  );
  if (!proposal) throw new Error(`Proposal ${proposalId} not found`);
  return proposal;
}

// /proposal_votes only accepts the bech32 ID.
async function fetchProposalVotes(bech32ProposalId: string): Promise<KoiosProposalVote[]> {
  return koiosAll<KoiosProposalVote>("/proposal_votes?order=block_time.desc,voter_id.asc", {
    _proposal_id: bech32ProposalId,
  });
}

/**
 * Full CIP-1694 governance module — 13 tools.
 *
 * Governance went live on Cardano mainnet with the Plomin Hard Fork (Jan 2025).
 * Three voting bodies: DReps (delegated representatives), SPOs (stake pool operators),
 * and the Constitutional Committee (CC).
 *
 * Data is enriched at the MCP layer:
 *   - Proposal titles and abstracts fetched from CIP-100/108 IPFS metadata
 *   - Vote tallies aggregated per proposal in get_proposal_details
 *   - Outcome predictions calculated from current vote distribution
 *   - DRep identity fetched from CIP-119 IPFS metadata
 *   - DRep voting patterns computed from full vote history
 */
export function registerGovernanceModule(server: McpServer): void {

  // ── Proposals ─────────────────────────────────────────────────────────────

  server.tool(
    "list_governance_proposals",
    "List Cardano CIP-1694 governance proposals, enriched with human-readable titles and abstracts " +
      "fetched from CIP-100/108 IPFS metadata anchors. " +
      "Filter by status (active/ratified/enacted/expired/dropped) or action type. " +
      "Returns: proposal IDs, types, epoch info, deposit amounts, titles, and abstracts. " +
      "For full vote tallies and outcome predictions use get_proposal_details.",
    {
      status: z
        .enum(["active", "ratified", "enacted", "expired", "dropped"])
        .optional()
        .describe("Filter proposals by status (default: all statuses)"),
      action_type: z
        .enum([
          "MotionOfNoConfidence",
          "UpdateCommittee",
          "UpdateConstitution",
          "HardForkInitiation",
          "ParameterChange",
          "TreasuryWithdrawal",
          "InfoAction",
        ])
        .optional()
        .describe("Filter by governance action type (optional)"),
    },
    async ({ status, action_type }) => {
      try {
        const raw = await koiosAll<KoiosProposal<CipMetadataDocument>>(
          "/proposal_list?order=block_time.desc,proposal_id.asc"
        );

        const filtered = raw
          .map((p) => ({ proposal: toGovernanceProposal(p), metaJson: p.meta_json }))
          .filter(({ proposal }) => !status || proposal.proposal_status === status)
          .filter(({ proposal }) => !action_type || proposal.gov_action_type === action_type);

        // Enrich each proposal with IPFS metadata where Koios hasn't indexed it
        const enriched = await Promise.all(
          filtered.map(async ({ proposal: p, metaJson }) => {
            let meta = extractProposalMeta(metaJson);

            if (!meta.title && p.meta_url) {
              const doc = await fetchCip100(p.meta_url);
              if (doc) meta = extractProposalMeta(doc);
            }

            return {
              proposal_id:      p.proposal_id,
              tx_hash:          p.tx_hash,
              cert_index:       p.cert_index,
              gov_action_type:  p.gov_action_type,
              proposal_status:  p.proposal_status,
              epoch_no:         p.epoch_no,
              epoch_expiry:     p.epoch_expiry,
              deposit_lovelace: p.deposit,
              meta_url:         p.meta_url,
              // Enriched fields:
              title:                 meta.title,
              abstract:              meta.abstract ? meta.abstract.slice(0, 300) : null,
              withdrawal_lovelace:   p.withdrawal_lovelace,
              withdrawal_ada:        lovelaceToAda(p.withdrawal_lovelace),
            };
          })
        );

        return ok({
          count: enriched.length,
          filter: { status: status ?? "all", action_type: action_type ?? "all" },
          note: "titles and abstracts enriched from CIP-100/108 IPFS metadata. Use get_proposal_details for vote tallies and outcome prediction.",
          proposals: enriched,
        });
      } catch (e: unknown) {
        return err(e instanceof Error ? e.message : String(e));
      }
    }
  );

  server.tool(
    "get_proposal_details",
    "Get full details for a single governance proposal, including: " +
      "complete CIP-100/108 IPFS metadata (title, abstract, rationale, motivation), " +
      "vote tally broken down by voter role (DRep / SPO / CC), " +
      "and an AI-free outcome prediction based on the current vote distribution vs the ~67% threshold. " +
      "Use this after list_governance_proposals to drill into a specific proposal.",
    {
      proposal_id: z
        .string()
        .describe(
          "Proposal ID in CIP-129 bech32 format (gov_action1...) " +
            "or txHash#certIndex format (e.g. abc123...#0)"
        ),
    },
    async ({ proposal_id }) => {
      try {
        const raw = await findProposal(proposal_id);
        const votes = await fetchProposalVotes(raw.proposal_id);
        const p = toGovernanceProposal(raw);

        // Enrich with full IPFS metadata
        let meta = extractProposalMeta(raw.meta_json);
        if (!meta.title && p.meta_url) {
          const doc = await fetchCip100(p.meta_url);
          if (doc) meta = extractProposalMeta(doc);
        }

        // Aggregate vote tallies per role
        const tally = { yes: 0, no: 0, abstain: 0 };
        const byRole: Record<string, { yes: number; no: number; abstain: number }> = {};

        for (const v of votes) {
          const choice = toVoteChoice(v.vote);
          const roleTally = (byRole[toVoterRole(v.voter_role)] ??= { yes: 0, no: 0, abstain: 0 });
          tally[choice]++;
          roleTally[choice]++;
        }

        const total = tally.yes + tally.no + tally.abstain;
        const yesPct    = total ? Math.round((tally.yes / total) * 100) : 0;
        const noPct     = total ? Math.round((tally.no  / total) * 100) : 0;
        const abstainPct = total ? Math.round((tally.abstain / total) * 100) : 0;

        const outcome = predictOutcome(tally);

        return ok({
          proposal_id:      p.proposal_id,
          tx_hash:          p.tx_hash,
          cert_index:       p.cert_index,
          gov_action_type:  p.gov_action_type,
          proposal_status:  p.proposal_status,
          epoch_no:         p.epoch_no,
          epoch_expiry:     p.epoch_expiry,
          deposit_lovelace: p.deposit,
          meta_url:         p.meta_url,
          return_address:   p.return_address,
          withdrawal_lovelace: p.withdrawal_lovelace,
          withdrawal_ada:      lovelaceToAda(p.withdrawal_lovelace),
          // Full IPFS metadata
          title:      meta.title,
          abstract:   meta.abstract,
          rationale:  meta.rationale,
          motivation: meta.motivation,
          // Vote data
          vote_summary: {
            total_votes:  total,
            yes:          tally.yes,
            no:           tally.no,
            abstain:      tally.abstain,
            yes_pct:      yesPct,
            no_pct:       noPct,
            abstain_pct:  abstainPct,
            by_role:      byRole,
          },
          // Outcome prediction
          outcome_prediction: outcome,
        });
      } catch (e: unknown) {
        return err(e instanceof Error ? e.message : String(e));
      }
    }
  );

  server.tool(
    "get_proposal_votes",
    "Get all votes cast on a specific governance proposal. " +
      "Returns votes from DReps, SPOs, and Constitutional Committee members. " +
      "Each vote includes: voter ID, role, choice (yes/no/abstain), time, and rationale URL.",
    {
      proposal_id: z
        .string()
        .describe("Proposal ID in bech32 (gov_action1...) or txHash#certIndex format"),
      voter_role: z
        .enum(["drep", "spo", "committee"])
        .optional()
        .describe("Filter votes by voter role (optional)"),
    },
    async ({ proposal_id, voter_role }) => {
      try {
        const bech32Id = proposal_id.includes("#")
          ? (await findProposal(proposal_id)).proposal_id
          : proposal_id;

        const votes = (await fetchProposalVotes(bech32Id)).map((v) => ({
          ...v,
          voter_role: toVoterRole(v.voter_role),
          vote: toVoteChoice(v.vote),
        }));

        const filtered = voter_role
          ? votes.filter((v) => v.voter_role === voter_role)
          : votes;

        const summary = {
          yes:     filtered.filter((v) => v.vote === "yes").length,
          no:      filtered.filter((v) => v.vote === "no").length,
          abstain: filtered.filter((v) => v.vote === "abstain").length,
        };

        return ok({
          proposal_id,
          total_votes: filtered.length,
          summary,
          votes: filtered,
        });
      } catch (e: unknown) {
        return err(e instanceof Error ? e.message : String(e));
      }
    }
  );

  // ── DReps ─────────────────────────────────────────────────────────────────

  server.tool(
    "list_dreps",
    "List all registered Cardano Delegated Representatives (DReps). " +
      "Returns DRep IDs (bech32 drep1...), voting power, and registration status. " +
      "For full identity and voting history use get_drep_profile.",
    {
      status: z
        .enum(["registered", "retired", "any"])
        .default("registered")
        .describe("Filter by DRep registration status (default: registered)"),
    },
    async ({ status }) => {
      try {
        const epoch = await currentEpoch();
        const [dreps, votingPowers] = await Promise.all([
          koiosAll<KoiosDRepListItem>("/drep_list?order=drep_id.asc"),
          fetchVotingPowers(epoch),
        ]);

        const filtered = dreps
          .filter((d) => status === "any" || d.registered === (status === "registered"))
          .map((d) => ({
            ...d,
            voting_power: votingPowers && (votingPowers.get(d.drep_id) ?? "0"),
          }));

        const totalVotingPower =
          votingPowers &&
          filtered.reduce((sum, d) => sum + BigInt(d.voting_power ?? 0), 0n).toString();

        return ok({
          count: filtered.length,
          epoch,
          total_voting_power_lovelace: totalVotingPower,
          total_voting_power_ada: lovelaceToAda(totalVotingPower),
          ...(!votingPowers && {
            note: "Koios did not return voting power for the full list, so it is null here. Use get_drep_info for a single DRep.",
          }),
          dreps: filtered.map((d) => ({
            drep_id:           d.drep_id,
            voting_power_ada:  lovelaceToAda(d.voting_power),
            voting_power_lovelace: d.voting_power,
            registered:        d.registered,
            retired:           !d.registered,
            has_script:        d.has_script,
          })),
        });
      } catch (e: unknown) {
        return err(e instanceof Error ? e.message : String(e));
      }
    }
  );

  server.tool(
    "get_drep_info",
    "Get basic information about a specific DRep: voting power, deposit, registration status, and metadata URL. " +
      "For full identity (name, bio from CIP-119) and voting history use get_drep_profile instead.",
    {
      drep_id: z.string().describe("DRep ID in bech32 format (drep1...) or hex"),
    },
    async ({ drep_id }) => {
      try {
        const dreps = await koios<KoiosDRepInfo[]>("/drep_info", { _drep_ids: [drep_id] });
        if (dreps.length === 0) throw new Error(`DRep ${drep_id} not found`);

        const d = dreps[0]!;

        // Enrich with CIP-119 IPFS identity metadata
        const doc = await fetchCip100(d.meta_url);
        const identity = doc ? extractDRepMeta(doc) : null;

        return ok({
          ...d,
          status: toDRepStatus(d),
          voting_power_lovelace: d.amount,
          voting_power_ada: lovelaceToAda(d.amount),
          identity,
        });
      } catch (e: unknown) {
        return err(e instanceof Error ? e.message : String(e));
      }
    }
  );

  server.tool(
    "get_drep_profile",
    "Get a complete profile for a DRep including: " +
      "identity (name, bio, objectives, qualifications, links from CIP-119 IPFS metadata), " +
      "voting power in ADA, registration status, " +
      "voting statistics (total votes cast, % yes/no/abstain, breakdown by governance action type), " +
      "and the 10 most recent votes with proposal types. " +
      "Use this when a user asks 'who is DRep X', 'how does DRep X vote', or 'tell me about DRep X'.",
    {
      drep_id: z.string().describe("DRep ID in bech32 format (drep1...) or hex"),
    },
    async ({ drep_id }) => {
      try {
        // /drep_votes does not say what kind of proposal each vote was on.
        const [dreps, votes, proposals] = await Promise.all([
          koios<KoiosDRepInfo[]>("/drep_info", { _drep_ids: [drep_id] }),
          koiosAll<KoiosVoterVote>("/drep_votes?order=block_time.desc,proposal_id.asc", { _drep_id: drep_id }),
          koiosAll<Pick<KoiosProposal, "proposal_id" | "proposal_type">>(
            "/proposal_list?select=proposal_id,proposal_type&order=proposal_id.asc"
          ),
        ]);
        const actionTypeById = new Map(
          proposals.map((p) => [p.proposal_id, toGovActionType(p.proposal_type)])
        );

        if (dreps.length === 0) throw new Error(`DRep ${drep_id} not found`);
        const d = dreps[0]!;

        // Enrich with CIP-119 IPFS identity metadata
        const doc = await fetchCip100(d.meta_url);
        const identity = doc ? extractDRepMeta(doc) : null;

        // Compute voting statistics
        const totals = { yes: 0, no: 0, abstain: 0 };
        const byActionType: Record<string, { yes: number; no: number; abstain: number }> = {};

        for (const v of votes) {
          const choice = toVoteChoice(v.vote);
          const actionType = actionTypeById.get(v.proposal_id) ?? "Unknown";
          const typeTally = (byActionType[actionType] ??= { yes: 0, no: 0, abstain: 0 });
          totals[choice]++;
          typeTally[choice]++;
        }

        const totalVotes = totals.yes + totals.no + totals.abstain;

        const votingStats = {
          total_votes: totalVotes,
          yes:         totals.yes,
          no:          totals.no,
          abstain:     totals.abstain,
          yes_pct:     totalVotes ? Math.round((totals.yes / totalVotes) * 100) : 0,
          no_pct:      totalVotes ? Math.round((totals.no  / totalVotes) * 100) : 0,
          abstain_pct: totalVotes ? Math.round((totals.abstain / totalVotes) * 100) : 0,
          by_action_type: byActionType,
        };

        // Most recent 10 votes
        const recentVotes = votes
          .slice()
          .sort((a, b) => b.block_time - a.block_time)
          .slice(0, 10)
          .map((v) => ({
            proposal_id:    v.proposal_id,
            gov_action_type: actionTypeById.get(v.proposal_id) ?? null,
            vote:           toVoteChoice(v.vote),
            tx_hash:        v.vote_tx_hash,
            meta_url:       v.meta_url,
          }));

        return ok({
          drep_id:               d.drep_id,
          status:                toDRepStatus(d),
          voting_power_lovelace: d.amount,
          voting_power_ada:      lovelaceToAda(d.amount),
          deposit_lovelace:      d.deposit,
          has_script:            d.has_script,
          expires_epoch:         d.expires_epoch_no,
          meta_url:              d.meta_url,
          identity,
          voting_stats:  votingStats,
          recent_votes:  recentVotes,
        });
      } catch (e: unknown) {
        return err(e instanceof Error ? e.message : String(e));
      }
    }
  );

  server.tool(
    "get_drep_votes",
    "Get all governance votes cast by a specific DRep. " +
      "Returns proposal IDs, vote choices, and transaction info for each vote. " +
      "Useful for evaluating a DRep's governance track record before delegating.",
    {
      drep_id: z.string().describe("DRep ID in bech32 format (drep1...)"),
    },
    async ({ drep_id }) => {
      try {
        const votes = await koios<KoiosVoterVote[]>("/drep_votes", { _drep_id: drep_id });
        return ok({ drep_id, vote_count: votes.length, votes });
      } catch (e: unknown) {
        return err(e instanceof Error ? e.message : String(e));
      }
    }
  );

  server.tool(
    "get_drep_delegators",
    "Get all addresses that have delegated their voting power to a specific DRep. " +
      "Returns delegator addresses and their delegated stake amounts in lovelace.",
    {
      drep_id: z.string().describe("DRep ID in bech32 format (drep1...)"),
    },
    async ({ drep_id }) => {
      try {
        const delegators = await koiosAll<{
          stake_address: string;
          amount: string;
          epoch_no: number;
        }>("/drep_delegators?order=epoch_no.desc,stake_address.asc", { _drep_id: drep_id });

        const totalDelegated = delegators.reduce((sum, d) => sum + BigInt(d.amount), 0n);

        return ok({
          drep_id,
          delegator_count: delegators.length,
          total_delegated_lovelace: totalDelegated.toString(),
          total_delegated_ada: lovelaceToAda(totalDelegated.toString()),
          delegators,
        });
      } catch (e: unknown) {
        return err(e instanceof Error ? e.message : String(e));
      }
    }
  );

  // ── Constitutional Committee ───────────────────────────────────────────────

  server.tool(
    "list_committee_members",
    "List all current Cardano Constitutional Committee (CC) members. " +
      "The CC votes on constitutional matters and parameter changes. " +
      "Returns hot/cold credential IDs, status, expiration epoch, and script status.",
    {},
    async () => {
      try {
        const [epoch, [committee]] = await Promise.all([
          currentEpoch(),
          koios<KoiosCommitteeInfo[]>("/committee_info"),
        ]);
        const members = (committee?.members ?? []).map((m) => ({
          ...m,
          status: toCommitteeMemberStatus(m, epoch),
        }));

        return ok({
          total_members:      members.length,
          active_count:       members.filter((m) => m.status === "active").length,
          expired_count:      members.filter((m) => m.status === "expired").length,
          quorum_numerator:   committee?.quorum_numerator ?? null,
          quorum_denominator: committee?.quorum_denominator ?? null,
          members,
        });
      } catch (e: unknown) {
        return err(e instanceof Error ? e.message : String(e));
      }
    }
  );

  server.tool(
    "get_committee_member_votes",
    "Get all governance votes cast by a Constitutional Committee member. " +
      "Use the hot credential ID (cc_hot1...) to identify the member.",
    {
      cc_hot_id: z.string().describe("Constitutional Committee hot credential ID (bech32 cc_hot1... or hex)"),
    },
    async ({ cc_hot_id }) => {
      try {
        const votes = await koios<KoiosVoterVote[]>("/committee_votes", { _cc_hot_id: cc_hot_id });
        return ok({ cc_hot_id, vote_count: votes.length, votes });
      } catch (e: unknown) {
        return err(e instanceof Error ? e.message : String(e));
      }
    }
  );

  server.tool(
    "get_voter_proposal_votes",
    "Get all governance votes for a specific voter on all proposals. " +
      "Works for any voter role: DRep, SPO, or Constitutional Committee member.",
    {
      voter_id: z.string().describe("Voter ID — DRep (drep1...), SPO pool ID (pool1...), or CC hot ID"),
      voter_role: z.enum(["drep", "spo", "committee"]).describe("Role of the voter"),
    },
    async ({ voter_id, voter_role }) => {
      try {
        const endpointMap: Record<VoterRole, string> = {
          drep: "/drep_votes",
          spo: "/pool_votes",
          committee: "/committee_votes",
        };
        const bodyKeyMap: Record<VoterRole, string> = {
          drep: "_drep_id",
          spo: "_pool_bech32",
          committee: "_cc_hot_id",
        };
        const votes = await koios<KoiosVoterVote[]>(endpointMap[voter_role], { [bodyKeyMap[voter_role]]: voter_id });
        return ok({ voter_id, voter_role, vote_count: votes.length, votes });
      } catch (e: unknown) {
        return err(e instanceof Error ? e.message : String(e));
      }
    }
  );

  // ── Treasury & Constitution ────────────────────────────────────────────────

  server.tool(
    "get_treasury_balance",
    "Get the current Cardano treasury balance in lovelace and ADA. " +
      "The treasury accumulates from transaction fees and protocol reserve draws. " +
      "Treasury withdrawals require a governance proposal and vote.",
    {},
    async () => {
      try {
        const [latest] = await koios<Array<{
          treasury: string;
          reserves: string;
          epoch_no: number;
        }>>("/totals?order=epoch_no.desc&limit=1");
        if (!latest) throw new Error("No totals data returned from Koios");

        const treasuryLovelace = BigInt(latest.treasury);
        const reservesLovelace = BigInt(latest.reserves);

        return ok({
          epoch:            latest.epoch_no,
          treasury_lovelace: latest.treasury,
          treasury_ada:      (treasuryLovelace / 1_000_000n).toString(),
          reserves_lovelace: latest.reserves,
          reserves_ada:      (reservesLovelace / 1_000_000n).toString(),
        });
      } catch (e: unknown) {
        return err(e instanceof Error ? e.message : String(e));
      }
    }
  );

  server.tool(
    "get_constitution",
    "Get the current Cardano on-chain constitution. " +
      "Returns the IPFS URL of the constitution document and its hash.",
    {},
    async () => {
      try {
        // Koios has no constitution endpoint, so read it from the action that enacted it.
        const [latest] = await koios<KoiosProposal[]>(
          "/proposal_list?proposal_type=eq.NewConstitution&enacted_epoch=not.is.null&order=enacted_epoch.desc&limit=1"
        );
        if (!latest) {
          throw new Error(
            "No constitution has been enacted by governance action on this network, so Koios has no record of it"
          );
        }

        return ok({
          epoch:       latest.enacted_epoch,
          proposal_id: latest.proposal_id,
          ...parseConstitution(latest.proposal_description),
        });
      } catch (e: unknown) {
        return err(e instanceof Error ? e.message : String(e));
      }
    }
  );
}

export type { GovActionType, ProposalStatus, VoterRole };
