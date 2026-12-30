import { describe, it, expect, vi, beforeEach } from "vitest";
import proposalFixture from "./fixtures/proposal.json";
import drepFixture from "./fixtures/drep.json";

vi.mock("../src/lib/koios.js", () => ({
  koios: vi.fn(),
  koiosAll: vi.fn(),
}));

const { koios, koiosAll } = await import("../src/lib/koios.js");
const koiosMock = vi.mocked(koios);
const koiosAllMock = vi.mocked(koiosAll);

const proposal = proposalFixture[0]!;
const drep = drepFixture[0]!;

/** Answers koios() and koiosAll() by endpoint, so tests do not depend on call order. */
function mockEndpoints(responses: Record<string, unknown>) {
  const respond = async (path: string) => {
    const { pathname: endpoint, searchParams } = new URL(path, "https://koios.test");
    if (!(endpoint in responses)) throw new Error(`Unexpected Koios call: ${path}`);

    // Koios answers 400 when sorting by a column that is left out of `select`.
    const selected = searchParams.get("select")?.split(",");
    const sortedBy = searchParams.get("order")?.split(",").map((o) => o.split(".")[0]!) ?? [];
    const missing = sortedBy.filter((column) => selected && !selected.includes(column));
    if (missing.length) throw new Error(`Sorted by unselected column ${missing}: ${path}`);

    return responses[endpoint];
  };
  koiosMock.mockImplementation(respond as never);
  koiosAllMock.mockImplementation(respond as never);
}

function proposalVote(voter_role: string, voter_id: string, vote: string) {
  return {
    block_time: 1700000000,
    voter_role,
    voter_id,
    voter_hex: "ab",
    voter_has_script: false,
    vote,
    meta_url: null,
    meta_hash: null,
  };
}

function createMockServer() {
  const tools: Record<string, { handler: Function }> = {};
  return {
    tool(name: string, _desc: string, _schema: unknown, handler: Function) {
      tools[name] = { handler };
    },
    tools,
  };
}

describe("governance module", () => {
  let server: ReturnType<typeof createMockServer>;

  beforeEach(async () => {
    server = createMockServer();
    vi.resetAllMocks();
    const { registerGovernanceModule } = await import(
      "../src/modules/governance/index.js"
    );
    registerGovernanceModule(server as never);
  });

  describe("list_governance_proposals", () => {
    async function list(args: Record<string, unknown>) {
      const result = await server.tools["list_governance_proposals"]!.handler(args);
      expect(result.isError).toBeUndefined();
      return JSON.parse(result.content[0].text);
    }

    it("returns all proposals when no filter", async () => {
      mockEndpoints({ "/proposal_list": proposalFixture });

      const data = await list({});

      expect(data.count).toBe(1);
      expect(data.proposals[0]).toMatchObject({
        proposal_id: proposal.proposal_id,
        tx_hash: proposal.proposal_tx_hash,
        cert_index: 0,
        gov_action_type: "InfoAction",
        proposal_status: "active",
        epoch_no: 450,
        epoch_expiry: 456,
        title: "Test proposal",
        withdrawal_lovelace: null,
      });
    });

    it("filters by status", async () => {
      mockEndpoints({
        "/proposal_list": [
          proposal,
          { ...proposal, proposal_id: "enacted", ratified_epoch: 451, enacted_epoch: 452 },
          { ...proposal, proposal_id: "expired", expired_epoch: 457, dropped_epoch: 458 },
        ],
      });

      const idsWithStatus = async (status: string) =>
        (await list({ status })).proposals.map((p: { proposal_id: string }) => p.proposal_id);

      expect(await idsWithStatus("active")).toEqual([proposal.proposal_id]);
      expect(await idsWithStatus("enacted")).toEqual(["enacted"]);
      expect(await idsWithStatus("expired")).toEqual(["expired"]);
      expect(await idsWithStatus("dropped")).toEqual([]);
    });

    it("filters by action_type using the names from the tool schema", async () => {
      mockEndpoints({
        "/proposal_list": [
          proposal,
          {
            ...proposal,
            proposal_type: "TreasuryWithdrawals",
            withdrawal: [
              { stake_address: "stake1a", amount: "1000000" },
              { stake_address: "stake1b", amount: "2000000" },
            ],
          },
        ],
      });

      const data = await list({ action_type: "TreasuryWithdrawal" });

      expect(data.count).toBe(1);
      expect(data.proposals[0].gov_action_type).toBe("TreasuryWithdrawal");
      expect(data.proposals[0].withdrawal_lovelace).toBe("3000000");
      expect((await list({ action_type: "ParameterChange" })).count).toBe(0);
    });

    it("survives a proposal whose metadata is not text", async () => {
      mockEndpoints({
        "/proposal_list": [
          { ...proposal, meta_url: null, meta_json: { body: { title: ["x"], abstract: { a: 1 } } } },
          proposal,
        ],
      });

      const data = await list({});

      expect(data.proposals.map((p: { title: string | null }) => p.title)).toEqual([
        null,
        "Test proposal",
      ]);
    });

    it("returns error on koios failure", async () => {
      koiosAllMock.mockRejectedValueOnce(new Error("Koios unavailable"));

      const result = await server.tools["list_governance_proposals"]!.handler({});

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("Koios unavailable");
    });
  });

  describe("get_proposal_details", () => {
    it("looks the proposal up by its bech32 ID and tallies its votes", async () => {
      mockEndpoints({
        "/proposal_list": proposalFixture,
        "/proposal_votes": [
          proposalVote("DRep", "drep1a", "Yes"),
          proposalVote("SPO", "pool1b", "No"),
          proposalVote("ConstitutionalCommittee", "cc_hot1c", "Abstain"),
        ],
      });

      const result = await server.tools["get_proposal_details"]!.handler({
        proposal_id: proposal.proposal_id,
      });

      expect(koiosMock).toHaveBeenCalledWith(
        `/proposal_list?proposal_id=eq.${proposal.proposal_id}`
      );
      expect(result.isError).toBeUndefined();
      const data = JSON.parse(result.content[0].text);
      expect(data.deposit_lovelace).toBe("1000000000");
      expect(data.vote_summary).toMatchObject({
        total_votes: 3,
        by_role: {
          drep: { yes: 1, no: 0, abstain: 0 },
          spo: { yes: 0, no: 1, abstain: 0 },
          committee: { yes: 0, no: 0, abstain: 1 },
        },
      });
    });

    it("accepts txHash#certIndex", async () => {
      mockEndpoints({ "/proposal_list": proposalFixture, "/proposal_votes": [] });

      await server.tools["get_proposal_details"]!.handler({ proposal_id: "abcd#1" });

      expect(koiosMock).toHaveBeenCalledWith(
        "/proposal_list?proposal_tx_hash=eq.abcd&proposal_index=eq.1"
      );
      expect(koiosAllMock).toHaveBeenCalledWith(
        expect.stringContaining("/proposal_votes"),
        { _proposal_id: proposal.proposal_id }
      );
    });

    it("returns error when proposal not found", async () => {
      mockEndpoints({ "/proposal_list": [] });

      const result = await server.tools["get_proposal_details"]!.handler({
        proposal_id: "gov_action1notexist",
      });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("not found");
    });
  });

  describe("get_proposal_votes", () => {
    const votes = [
      proposalVote("DRep", "drep1a", "Yes"),
      proposalVote("DRep", "drep1b", "No"),
      proposalVote("SPO", "pool1c", "Abstain"),
      proposalVote("ConstitutionalCommittee", "cc_hot1d", "Yes"),
    ];

    it("summarizes yes/no/abstain counts", async () => {
      mockEndpoints({ "/proposal_votes": votes });

      const result = await server.tools["get_proposal_votes"]!.handler({ proposal_id: "gov1" });

      expect(result.isError).toBeUndefined();
      const data = JSON.parse(result.content[0].text);
      expect(data.total_votes).toBe(4);
      expect(data.summary).toEqual({ yes: 2, no: 1, abstain: 1 });
    });

    it.each([
      ["drep", 2],
      ["spo", 1],
      ["committee", 1],
    ])("filters by voter_role %s", async (voter_role, expected) => {
      mockEndpoints({ "/proposal_votes": votes });

      const result = await server.tools["get_proposal_votes"]!.handler({
        proposal_id: "gov1",
        voter_role,
      });

      expect(JSON.parse(result.content[0].text).total_votes).toBe(expected);
    });
  });

  describe("list_dreps", () => {
    const listed = [
      { drep_id: "drep1a", hex: "aa", has_script: false, registered: true },
      { drep_id: "drep1b", hex: "bb", has_script: false, registered: true },
      { drep_id: "drep1c", hex: "cc", has_script: true, registered: false },
    ];

    beforeEach(() => {
      mockEndpoints({
        "/tip": [{ epoch_no: 460 }],
        "/drep_list": listed,
        "/drep_voting_power_history": [
          { drep_id: "drep1a", epoch_no: 460, amount: "10000000000" },
          { drep_id: "drep_always_abstain", epoch_no: 460, amount: "999" },
        ],
      });
    });

    it("returns registered dreps with their current voting power", async () => {
      const result = await server.tools["list_dreps"]!.handler({ status: "registered" });

      expect(result.isError).toBeUndefined();
      const data = JSON.parse(result.content[0].text);
      expect(data.count).toBe(2);
      expect(data.epoch).toBe(460);
      expect(data.total_voting_power_lovelace).toBe("10000000000");
      expect(data.dreps.map((d: { voting_power_lovelace: string }) => d.voting_power_lovelace)).toEqual([
        "10000000000",
        "0",
      ]);
    });

    it("still lists dreps, without voting power, when Koios is too slow to return it", async () => {
      mockEndpoints({ "/tip": [{ epoch_no: 460 }], "/drep_list": listed });

      const result = await server.tools["list_dreps"]!.handler({ status: "registered" });

      expect(result.isError).toBeUndefined();
      const data = JSON.parse(result.content[0].text);
      expect(data.count).toBe(2);
      expect(data.total_voting_power_lovelace).toBeNull();
      expect(data.dreps[0].voting_power_lovelace).toBeNull();
      expect(data.note).toContain("get_drep_info");
    });

    it.each([
      ["retired", ["drep1c"]],
      ["any", ["drep1a", "drep1b", "drep1c"]],
    ])("filters by status %s", async (status, expected) => {
      const result = await server.tools["list_dreps"]!.handler({ status });

      const data = JSON.parse(result.content[0].text);
      expect(data.dreps.map((d: { drep_id: string }) => d.drep_id)).toEqual(expected);
    });
  });

  describe("get_drep_info", () => {
    it("returns voting power and status", async () => {
      mockEndpoints({ "/drep_info": drepFixture });

      const result = await server.tools["get_drep_info"]!.handler({ drep_id: drep.drep_id });

      expect(JSON.parse(result.content[0].text)).toMatchObject({
        status: "active",
        voting_power_lovelace: "10000000000",
        voting_power_ada: "10000",
      });
    });
  });

  describe("get_drep_profile", () => {
    it("groups votes by the type of the proposal voted on", async () => {
      mockEndpoints({
        "/drep_info": [{ ...drep, active: false }],
        "/drep_votes": [
          {
            proposal_id: proposal.proposal_id,
            proposal_tx_hash: proposal.proposal_tx_hash,
            proposal_index: 0,
            vote_tx_hash: "votetx",
            block_time: 1700000000,
            vote: "Yes",
            meta_url: null,
            meta_hash: null,
          },
        ],
        "/proposal_list": proposalFixture,
      });

      const result = await server.tools["get_drep_profile"]!.handler({ drep_id: drep.drep_id });

      expect(result.isError).toBeUndefined();
      const data = JSON.parse(result.content[0].text);
      expect(data.status).toBe("inactive");
      expect(data.voting_power_ada).toBe("10000");
      expect(data.expires_epoch).toBe(470);
      expect(data.voting_stats.by_action_type).toEqual({
        InfoAction: { yes: 1, no: 0, abstain: 0 },
      });
      expect(data.recent_votes[0]).toMatchObject({
        gov_action_type: "InfoAction",
        vote: "yes",
        tx_hash: "votetx",
      });
    });
  });

  describe("list_committee_members", () => {
    it("reads the members nested in /committee_info", async () => {
      const member = {
        status: "authorized",
        cc_cold_id: "cc_cold1a",
        cc_cold_hex: "aa",
        cc_cold_has_script: true,
        cc_hot_id: "cc_hot1a",
        cc_hot_hex: "bb",
        cc_hot_has_script: true,
        expiration_epoch: 500,
      };
      mockEndpoints({
        "/tip": [{ epoch_no: 460 }],
        "/committee_info": [
          {
            proposal_id: "gov_action1cc",
            quorum_numerator: 2,
            quorum_denominator: 3,
            members: [
              member,
              { ...member, expiration_epoch: 459 },
              { ...member, status: "resigned" },
              { ...member, status: "not_authorized", cc_hot_id: null },
            ],
          },
        ],
      });

      const result = await server.tools["list_committee_members"]!.handler({});

      const data = JSON.parse(result.content[0].text);
      expect(data).toMatchObject({
        total_members: 4,
        active_count: 1,
        expired_count: 1,
        quorum_numerator: 2,
        quorum_denominator: 3,
      });
      expect(data.members.map((m: { status: string }) => m.status)).toEqual([
        "active",
        "expired",
        "resigned",
        "not_authorized",
      ]);
    });

    it("reports an empty committee after a motion of no confidence", async () => {
      mockEndpoints({
        "/tip": [{ epoch_no: 460 }],
        "/committee_info": [
          { proposal_id: "gov_action1nc", quorum_numerator: null, quorum_denominator: null, members: null },
        ],
      });

      const result = await server.tools["list_committee_members"]!.handler({});

      expect(JSON.parse(result.content[0].text).total_members).toBe(0);
    });
  });

  describe("get_treasury_balance", () => {
    it("asks Koios for the newest epoch", async () => {
      koiosMock.mockResolvedValueOnce([
        { treasury: "1500000000000000", reserves: "8000000000000000", epoch_no: 450 },
      ]);

      const result = await server.tools["get_treasury_balance"]!.handler({});

      expect(koiosMock).toHaveBeenCalledWith("/totals?order=epoch_no.desc&limit=1");
      expect(result.isError).toBeUndefined();
      const data = JSON.parse(result.content[0].text);
      expect(data.epoch).toBe(450);
      expect(data.treasury_lovelace).toBe("1500000000000000");
      expect(data.treasury_ada).toBe("1500000000");
    });
  });

  describe("get_constitution", () => {
    it("reads the constitution from the action that enacted it", async () => {
      mockEndpoints({
        "/proposal_list": [
          {
            ...proposal,
            proposal_type: "NewConstitution",
            enacted_epoch: 609,
            proposal_description: {
              tag: "NewConstitution",
              contents: [
                { txId: "8c65", govActionIx: 0 },
                { anchor: { url: "ipfs://constitution", dataHash: "b368" }, script: "fa24" },
              ],
            },
          },
        ],
      });

      const result = await server.tools["get_constitution"]!.handler({});

      expect(JSON.parse(result.content[0].text)).toEqual({
        epoch: 609,
        proposal_id: proposal.proposal_id,
        url: "ipfs://constitution",
        data_hash: "b368",
        script_hash: "fa24",
      });
    });

    it("explains when no constitution was enacted by governance action", async () => {
      mockEndpoints({ "/proposal_list": [] });

      const result = await server.tools["get_constitution"]!.handler({});

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("No constitution has been enacted");
    });
  });

  describe("get_voter_proposal_votes", () => {
    it("routes drep to /drep_votes endpoint", async () => {
      koiosMock.mockResolvedValueOnce([]);

      const result = await server.tools["get_voter_proposal_votes"]!.handler({
        voter_id: "drep1abc",
        voter_role: "drep",
      });

      expect(koiosMock).toHaveBeenCalledWith("/drep_votes", { _drep_id: "drep1abc" });
      expect(result.isError).toBeUndefined();
    });

    it("routes spo to /pool_votes endpoint", async () => {
      koiosMock.mockResolvedValueOnce([]);

      await server.tools["get_voter_proposal_votes"]!.handler({
        voter_id: "pool1abc",
        voter_role: "spo",
      });

      expect(koiosMock).toHaveBeenCalledWith("/pool_votes", { _pool_bech32: "pool1abc" });
    });
  });
});
