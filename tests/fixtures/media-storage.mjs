import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

export async function createTestMediaStorage() {
  const root = await mkdtemp(path.join(await realpath(tmpdir()), "sephora-media-test-"));
  const videos = path.join(root, "videos");
  const dispose = () => rm(root, { recursive: true, force: true });
  try {
    await mkdir(videos);
    await writeFile(path.join(videos, ".content-video-active"), "", { flag: "wx" });
    return {
      env: {
        CONTENT_VIDEO_DIR: videos,
        CONTENT_VIDEO_DEFAULT_DIR: "",
        CONTENT_VIDEO_ARCHIVE_DIR: "",
        SCREEN_PHOTO_DIR: path.join(root, "screen-photos"),
        LOCATION_PHOTO_DIR: path.join(root, "location-photos"),
      },
      dispose,
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}
