/**
 * Aspect policy for scraped source images and sliced panels.
 *
 * The reference the operator supplied (771x324 px ≈ 2.38:1) is the shape of the
 * frames that kept slipping into recaps: an extreme wide close-up, or the thin
 * top/bottom strip of a scene. Those frames carry no usable artwork and their
 * text is already covered by the page-level OCR, so they are rejected as source
 * images and as panels.
 *
 * A normal webtoon page is tall (width / height ≪ 1). Only images that are at,
 * about, or wider than the reference width are unusable. The threshold is
 * expressed in width / height so a tall panel can never be rejected.
 */

/** Width / height of the operator's reference image (771 / 324). */
export const REFERENCE_ASPECT_RATIO = 771 / 324; // ≈ 2.3796

/**
 * Anything this wide (width / height) or wider is the reference shape: a
 * close-up band or a top/end-of-scene strip. 2.30 is deliberately just under
 * 2.38 so "about that ratio" is caught as well.
 */
export const UNUSABLE_WIDE_ASPECT = 2.30;

/** Height / width equivalent of {@link UNUSABLE_WIDE_ASPECT}. */
export const UNUSABLE_WIDE_HEIGHT_RATIO = 1 / UNUSABLE_WIDE_ASPECT;

function finitePositive(value: number | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/** True when a width/height ratio is at, about, or wider than the reference. */
export function isUnusableAspectRatio(ratio: number | undefined): boolean {
  return finitePositive(ratio) && ratio >= UNUSABLE_WIDE_ASPECT;
}

/** True when the pixel dimensions describe an unusable wide strip. */
export function isUnusableAspectSize(
  width: number | undefined,
  height: number | undefined
): boolean {
  if (!finitePositive(width) || !finitePositive(height)) return false;
  return width / height >= UNUSABLE_WIDE_ASPECT;
}

/** Human-readable reason for logs and coverage reports. */
export function unusableAspectReason(
  width: number | undefined,
  height: number | undefined
): string {
  const ratio =
    finitePositive(width) && finitePositive(height) ? width / height : 0;
  return `rejected wide strip / close-up (${width || '?'}x${height || '?'} ≈ ${ratio.toFixed(2)}:1 ≥ ${UNUSABLE_WIDE_ASPECT}:1 reference)`;
}

/**
 * Checks a scene-like object. `aspectRatio` is width / height and is preferred;
 * raw width/height are the fallback for records saved before the field existed.
 */
export function isUnusableSceneAspect(scene: {
  aspectRatio?: number;
  width?: number;
  height?: number;
}): boolean {
  if (isUnusableAspectRatio(scene.aspectRatio)) return true;
  return isUnusableAspectSize(scene.width, scene.height);
}
