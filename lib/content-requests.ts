import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";

export type ContentAsset = {
  id: string;
  name: string;
  size: number;
  receivedBytes: number;
  status: "uploading" | "ready" | "rejected";
  width: number | null;
  height: number | null;
  error: string | null;
  archiveState?: "copied" | "archived" | null;
  createdAt: string;
};

export type ContentScreen = {
  id: string;
  name: string;
  countryId: string;
  country: string;
  regionId: string;
  region: string;
  locationId: string;
  location: string;
  width: number | null;
  height: number | null;
  groupIds: string[];
};

export type ContentGroup = { id: string; name: string };
export type ContentMediaFolder = { id: string; name: string };
export type ContentMatch = "ready" | "missing" | "mismatch" | "unknown" | "unavailable";
export type ContentProgress = "pending" | "scheduled" | "verified" | "skipped" | "failed";
export type ContentStatus = "draft" | "submitted" | "in_review" | "changes_requested" | "scheduled" | "complete";
export type ContentMode = "replace" | "rotation";
export const contentAssignmentsChanged = "content_assignments_changed";

export type ContentTarget = {
  screen: ContentScreen;
  assetId: string | null;
  assetName: string | null;
  archived?: boolean;
  videoAvailable?: boolean;
  match: ContentMatch;
  progress: ContentProgress;
  playbackVerified?: boolean;
  cmsId: string | null;
};

export type ContentRequestDraft = {
  campaignName: string;
  folderId?: string;
  playbackStart: string;
  playbackEnd: string;
  mode: ContentMode;
  notes: string;
  targets: { screenId: string; assetId: string | null }[];
};

export type ContentRequest = Omit<ContentRequestDraft, "targets"> & {
  id: string;
  version: string;
  reviewNote: string;
  status: ContentStatus;
  createdAt: string;
  updatedAt: string;
  targets: ContentTarget[];
  editable: boolean;
  correctionDraft?: ContentRequestDraft;
  orphanedDraft?: boolean;
  releasableCmsScreenIds?: string[];
};

export function matchContentVideo(
  screen: Pick<ContentScreen, "width" | "height">,
  asset?: Pick<ContentAsset, "status" | "width" | "height"> | null,
): ContentMatch {
  if (!screen.width || !screen.height) return "unknown";
  if (asset?.status !== "ready" || !asset.width || !asset.height) return "missing";
  return asset.width === screen.width && asset.height === screen.height ? "ready" : "mismatch";
}

type AssignmentVideo = Pick<ContentAsset, "name" | "status" | "width" | "height" | "archiveState">;

export function contentAssignmentMatch(screen: ContentScreen | undefined, asset: AssignmentVideo | undefined, assetId: string | null): ContentMatch {
  if (!screen || (assetId && asset?.status !== "ready")) return "unavailable";
  return matchContentVideo(screen, asset);
}

export function reviewContentAssignments(
  draft: Pick<ContentRequestDraft, "folderId" | "targets">,
  screens: ReadonlyMap<string, ContentScreen>,
  assets: ReadonlyMap<string, AssignmentVideo>,
  linkedScreens: ReadonlySet<string>,
) {
  let warningCount = 0;
  const reviewed = draft.targets.filter(({ screenId }) => !linkedScreens.has(screenId)).map(({ screenId, assetId }) => {
    const screen = screens.get(screenId);
    const asset = assetId ? assets.get(assetId) : undefined;
    const match = contentAssignmentMatch(screen, asset, assetId);
    if (match !== "ready") warningCount++;
    return { screenId, assetId, match,
      screen: screen && [screen.name, screen.locationId, screen.location, screen.regionId, screen.region, screen.countryId, screen.country, screen.width, screen.height],
      video: asset && [asset.name, asset.status, asset.width, asset.height, asset.archiveState ?? null] };
  });
  const fingerprint = warningCount ? bytesToHex(sha256(new TextEncoder().encode(JSON.stringify([draft.folderId ?? null, reviewed])))) : null;
  return { warningCount, fingerprint };
}

export function contentScreenSize(name: string, ledResolution: string | null) {
  const dimensions = new Map<string, { width: number; height: number }>();
  for (const source of [name, ledResolution ?? ""]) {
    for (const match of source.matchAll(/(?<!\d)([1-9]\d{0,5})\s*[x×*]\s*([1-9]\d{0,5})(?!\d)/gi)) {
      const width = Number(match[1]);
      const height = Number(match[2]);
      dimensions.set(width + "x" + height, { width, height });
    }
  }
  // Conflicting measurements need review, and a wall's per-display size is not its canvas.
  if (dimensions.size !== 1) return { width: null, height: null };
  return [...dimensions.values()][0];
}

