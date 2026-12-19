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
  hasSavedPlaybackResolution?: true;
  resolutionWarning?: string;
};

export type ContentGroup = { id: string; name: string };
export type ContentMediaFolder = { id: string; name: string };
export type ContentStorageUsage = { usedBytes: number; limitBytes: number };
export function formatContentStorage(bytes: number) {
  if (bytes === 0) return "0 GiB";
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GiB`;
  return bytes >= 1024 ** 2 ? `${(bytes / 1024 ** 2).toFixed(1)} MiB` : `${Math.max(1, Math.round(bytes / 1024))} KiB`;
}
export type ContentVideoReference = { id: string; name: string; kind: "request" | "update" };
export type ContentRequestReport = { id: string; name: string; revision: number; shared: boolean };
export type ContentMatch = "ready" | "missing" | "mismatch" | "unknown" | "unavailable";
export type ContentProgress = "pending" | "scheduled" | "verified" | "skipped" | "failed";
export type ContentStatus = "draft" | "submitted" | "in_review" | "changes_requested" | "scheduled" | "complete";
export type ContentMode = "replace" | "rotation";
export const contentAssignmentsChanged = "content_assignments_changed";

export type ContentTarget = {
  screen: ContentScreen;
  assetId: string | null;
  autoMatch?: boolean;
  assetName: string | null;
  archived?: boolean;
  videoAvailable?: boolean;
  match: ContentMatch;
  progress: ContentProgress;
  playbackVerified?: boolean;
  cmsId: string | null;
  cmsPlaybackEnd?: string;
  cmsPlaybackEndOverridden?: boolean;
};

export type ContentDraftTarget = { screenId: string; assetId: string | null; autoMatch?: boolean };

export type ContentRequestDraft = {
  campaignName: string;
  folderId?: string;
  playbackStart: string;
  playbackEnd: string;
  mode: ContentMode;
  notes: string;
  targets: ContentDraftTarget[];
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
  assignmentFingerprint?: string;
  correctionDraft?: ContentRequestDraft;
  orphanedDraft?: boolean;
  historicalCmsOnly?: true;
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

type VideoDimensions = Pick<ContentAsset, "id" | "width" | "height">;

export function groupContentVideosBySize<Video extends VideoDimensions>(videos: Video[]) {
  const groups = new Map<string, Video[]>();
  for (const video of videos) {
    const size = `${video.width}x${video.height}`;
    const group = groups.get(size);
    if (group) group.push(video);
    else groups.set(size, [video]);
  }
  return groups;
}

export function contentVideoCandidates<Video extends VideoDimensions>(
  screen: Pick<ContentScreen, "width" | "height">,
  videosBySize: ReadonlyMap<string, Video[]>,
) {
  return screen.width && screen.height ? videosBySize.get(`${screen.width}x${screen.height}`) ?? [] : [];
}

export function automaticContentVideo(screen: ContentScreen | undefined, videosBySize: ReadonlyMap<string, VideoDimensions[]>) {
  if (!screen?.hasSavedPlaybackResolution) return null;
  const candidates = contentVideoCandidates(screen, videosBySize);
  return candidates.length === 1 ? candidates[0].id : null;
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
  const reviewed = draft.targets.filter(({ screenId }) => !linkedScreens.has(screenId)).map(({ screenId, assetId, autoMatch }) => {
    const screen = screens.get(screenId);
    const asset = assetId ? assets.get(assetId) : undefined;
    const match = contentAssignmentMatch(screen, asset, assetId);
    if (match !== "ready") warningCount++;
    return { screenId, assetId, match, ...(autoMatch && { autoMatch }),
      screen: screen && [screen.name, screen.locationId, screen.location, screen.regionId, screen.region, screen.countryId, screen.country, screen.width, screen.height],
      video: asset && [asset.name, asset.status, asset.width, asset.height, asset.archiveState ?? null] };
  });
  const fingerprint = bytesToHex(sha256(new TextEncoder().encode(JSON.stringify([draft.folderId ?? null, reviewed]))));
  return { warningCount, fingerprint };
}

// Match whole pixel dimensions while allowing punctuation around the pair.
const resolutionInText = /(?<!\d)(?<!(?:^|[\d\s([{])[.,])([1-9]\d{0,5})\s*[x×*]\s*([1-9]\d{0,5})(?!\d|[.,]\d)/gi;
const physicalUnit = "(?:mm|cm|m|(?:milli|centi)?met(?:er|re)s?|ft|feet|foot|inch(?:es)?|yd|yards?)";
const inchAbbreviation = String.raw`in(?![\p{L}\p{M}\p{N}_]|[-\u2010\u2011][\p{L}\p{M}])`;
const physicalUnitSuffix = new RegExp([
  String.raw`^\s*${physicalUnit}(?![\p{L}\p{M}\p{N}_])`,
  String.raw`^\s*\(\s*(?:${physicalUnit}|in)\s*\)`,
  String.raw`^\s*[′″]`,
  String.raw`^${inchAbbreviation}`,
  // A spaced "in" before another word can describe the screen's location.
  String.raw`^\s+${inchAbbreviation}(?=\s*(?:$|[-.,;:)/\]–—]))`,
].join("|"), "iu");
// A separated straight quote can also open a label after the dimensions.
const straightUnitSuffix = /^(?:["']|\s+["'](?=\s*(?:$|[-.,;:)/\]–—])))/;

function closesStraightQuote(prefix: string, quote: string) {
  const opening = prefix.lastIndexOf(quote);
  // A quote attached to a preceding word or number cannot open this phrase.
  return opening >= 0 && (opening === 0 || !/[\p{L}\p{M}\p{N}_]/u.test(prefix[opening - 1]))
    && !/^\s*[-.,;:)/\]–—]/.test(prefix.slice(opening + 1));
}

export function* pixelResolutionMatches(text: string) {
  for (const match of text.matchAll(resolutionInText)) {
    const suffix = text.slice(match.index + match[0].length);
    if (physicalUnitSuffix.test(suffix)) continue;
    const unitMark = straightUnitSuffix.exec(suffix)?.[0].trim();
    if (unitMark && !closesStraightQuote(text.slice(0, match.index), unitMark)) continue;
    yield match;
  }
}

export function contentScreenSize(
  name: string,
  hardwareResolution: string | null,
  screenType?: string | null,
  ledPlaybackResolution: string | null = null,
): Pick<ContentScreen, "width" | "height" | "hasSavedPlaybackResolution" | "resolutionWarning"> {
  const usesPlaybackResolution = screenType === "LCD" || screenType === "Video Wall";
  const dimensions = new Map<string, { width: number; height: number }>();
  for (const source of usesPlaybackResolution ? [name] : [name, hardwareResolution ?? ""]) {
    for (const match of pixelResolutionMatches(source)) {
      const width = Number(match[1]);
      const height = Number(match[2]);
      dimensions.set(width + "x" + height, { width, height });
    }
  }
  const playback = screenType === "LED" ? ledPlaybackResolution : usesPlaybackResolution ? hardwareResolution : null;
  const savedPlayback = playback?.trim();
  if (savedPlayback) {
    const [match] = savedPlayback.matchAll(resolutionInText);
    if (!match || match[0] !== savedPlayback) return { width: null, height: null };
    const resolved = { width: Number(match[1]), height: Number(match[2]), hasSavedPlaybackResolution: true as const };
    // An LED screen name can describe the full display independently of the playback window.
    if (screenType === "LED") return resolved;
    dimensions.delete(resolved.width + "x" + resolved.height);
    const differingSizes = [...dimensions.values()].map(size => `${size.width} × ${size.height} px`);
    if (!differingSizes.length) return resolved;
    return {
      ...resolved,
      resolutionWarning: `The current screen name contains ${differingSizes.join(", ")}. Video matching uses the saved playback resolution of ${resolved.width} × ${resolved.height} px.`,
    };
  }
  // Without a saved playback size, require one unambiguous size from the available sources.
  if (dimensions.size !== 1) return { width: null, height: null };
  return [...dimensions.values()][0];
}

