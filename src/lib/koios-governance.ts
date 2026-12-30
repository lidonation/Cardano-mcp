import type {
  CommitteeMemberStatus,
  DRepStatus,
  GovActionType,
  GovernanceProposal,
  ProposalStatus,
  VoteChoice,
  VoterRole,
} from "../types/cardano.js";

/**
 * Row shapes returned by the Koios governance endpoints, and the mapping from
 * them to the names this server's tools expose.
 * Source: https://github.com/cardano-community/koios-artifacts/tree/main/files/grest/rpc/governance
 */

export type KoiosProposalType =
  | "NoConfidence"
  | "NewCommittee"
  | "NewConstitution"
  | "HardForkInitiation"
  | "ParameterChange"
  | "TreasuryWithdrawals"
  | "InfoAction";

export interface KoiosProposal<Meta = unknown> {
  proposal_id: string;
  proposal_tx_hash: string;
  proposal_index: number;
  proposal_type: KoiosProposalType;
  proposal_description: unknown;
  deposit: string;
  return_address: string;
  proposed_epoch: number;
  ratified_epoch: number | null;
  enacted_epoch: number | null;
  dropped_epoch: number | null;
  expired_epoch: number | null;
  expiration: number;
  meta_url: string | null;
  meta_hash: string | null;
  meta_json: Meta | null;
  withdrawal: Array<{ stake_address: string; amount: string }> | null;
}

export interface KoiosProposalVote {
  block_time: number;
  voter_role: "DRep" | "SPO" | "ConstitutionalCommittee";
  voter_id: string;
  voter_hex: string;
  voter_has_script: boolean;
  vote: "Yes" | "No" | "Abstain";
  meta_url: string | null;
  meta_hash: string | null;
}

export interface KoiosVoterVote {
  proposal_id: string;
  proposal_tx_hash: string;
  proposal_index: number;
  vote_tx_hash: string;
  block_time: number;
  vote: "Yes" | "No" | "Abstain";
  meta_url: string | null;
  meta_hash: string | null;
}

export interface KoiosDRepListItem {
  drep_id: string;
  hex: string;
  has_script: boolean;
  registered: boolean;
}

export interface KoiosDRepInfo {
  drep_id: string;
  hex: string;
  has_script: boolean;
  drep_status: "registered" | "deregistered" | "not_registered";
  deposit: string | null;
  active: boolean;
  expires_epoch_no: number | null;
  amount: string;
  meta_url: string | null;
  meta_hash: string | null;
  live_delegator_count: number;
}

export interface KoiosCommitteeMember {
  status: "authorized" | "not_authorized" | "resigned";
  cc_cold_id: string;
  cc_cold_hex: string;
  cc_cold_has_script: boolean;
  cc_hot_id: string | null;
  cc_hot_hex: string | null;
  cc_hot_has_script: boolean | null;
  expiration_epoch: number;
}

export interface KoiosCommitteeInfo {
  proposal_id: string | null;
  quorum_numerator: number | null;
  quorum_denominator: number | null;
  members: KoiosCommitteeMember[] | null;
}

const GOV_ACTION_TYPES: Record<KoiosProposalType, GovActionType> = {
  NoConfidence: "MotionOfNoConfidence",
  NewCommittee: "UpdateCommittee",
  NewConstitution: "UpdateConstitution",
  HardForkInitiation: "HardForkInitiation",
  ParameterChange: "ParameterChange",
  TreasuryWithdrawals: "TreasuryWithdrawal",
  InfoAction: "InfoAction",
};

const VOTER_ROLES: Record<KoiosProposalVote["voter_role"], VoterRole> = {
  DRep: "drep",
  SPO: "spo",
  ConstitutionalCommittee: "committee",
};

export function toGovActionType(type: KoiosProposalType): GovActionType {
  return GOV_ACTION_TYPES[type];
}

export function toVoterRole(role: KoiosProposalVote["voter_role"]): VoterRole {
  return VOTER_ROLES[role];
}

export function toVoteChoice(vote: "Yes" | "No" | "Abstain"): VoteChoice {
  return vote.toLowerCase() as VoteChoice;
}

type ProposalEpochs = Pick<
  KoiosProposal,
  "ratified_epoch" | "enacted_epoch" | "dropped_epoch" | "expired_epoch"
>;

// Koios has no status field, and an expired proposal also gets a dropped_epoch
// one epoch later, so expired has to be tested before dropped.
export function toProposalStatus(p: ProposalEpochs): ProposalStatus {
  if (p.enacted_epoch !== null) return "enacted";
  if (p.expired_epoch !== null) return "expired";
  if (p.dropped_epoch !== null) return "dropped";
  if (p.ratified_epoch !== null) return "ratified";
  return "active";
}

export function toGovernanceProposal(p: KoiosProposal): GovernanceProposal {
  const withdrawals = p.withdrawal ?? [];
  return {
    proposal_id:     p.proposal_id,
    tx_hash:         p.proposal_tx_hash,
    cert_index:      p.proposal_index,
    gov_action_type: toGovActionType(p.proposal_type),
    epoch_no:        p.proposed_epoch,
    epoch_expiry:    p.expiration,
    proposal_status: toProposalStatus(p),
    meta_url:        p.meta_url,
    meta_hash:       p.meta_hash,
    deposit:         p.deposit,
    return_address:  p.return_address,
    withdrawal_lovelace: withdrawals.length
      ? withdrawals.reduce((sum, w) => sum + BigInt(w.amount), 0n).toString()
      : null,
    ratified_epoch:  p.ratified_epoch,
    enacted_epoch:   p.enacted_epoch,
    dropped_epoch:   p.dropped_epoch,
    expired_epoch:   p.expired_epoch,
  };
}

/** Koios filter for a proposal given as gov_action1... or txHash#certIndex. */
export function proposalFilter(proposalId: string): string {
  const [txHash, certIndex] = proposalId.split("#");
  return certIndex === undefined
    ? `proposal_id=eq.${encodeURIComponent(proposalId)}`
    : `proposal_tx_hash=eq.${encodeURIComponent(txHash ?? "")}&proposal_index=eq.${encodeURIComponent(certIndex)}`;
}

export function toDRepStatus(d: Pick<KoiosDRepInfo, "drep_status" | "active">): DRepStatus {
  if (d.drep_status === "deregistered") return "retired";
  if (d.drep_status === "not_registered") return "unregistered";
  return d.active ? "active" : "inactive";
}

export function toCommitteeMemberStatus(
  member: Pick<KoiosCommitteeMember, "status" | "expiration_epoch">,
  currentEpoch: number
): CommitteeMemberStatus {
  if (member.status === "resigned") return "resigned";
  if (member.expiration_epoch < currentEpoch) return "expired";
  return member.status === "authorized" ? "active" : "not_authorized";
}

/** Reads the anchor and guardrails script out of an enacted NewConstitution action. */
export function parseConstitution(description: unknown): {
  url: string;
  data_hash: string;
  script_hash: string | null;
} {
  const contents = (description as { contents?: unknown[] } | null)?.contents;
  const constitution = contents?.[1] as
    | { anchor?: { url?: string; dataHash?: string }; script?: string | null }
    | undefined;
  const { url, dataHash } = constitution?.anchor ?? {};
  if (!url || !dataHash) throw new Error("Unexpected constitution format from Koios");
  return { url, data_hash: dataHash, script_hash: constitution?.script ?? null };
}
