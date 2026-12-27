// Choices that stay on this phone (local storage): never synced, not part of the shell's settings file.
export function lsRead(key: string): string | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage.getItem(key);
  } catch {
    return null;
  }
}
/** False when the choice could not be stored. */
export function lsWrite(key: string, value: string): boolean {
  try {
    localStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

/** Month view: also list the days after the selected one (DC-29 4.7f). */
export const COMING_UP_KEY = "tide.coming_up";
export const comingUpOn = (): boolean => lsRead(COMING_UP_KEY) !== "off";

/** The side of Month on which Week lies, for the swipe on the list (DC-29 4.8e). */
export const WEEK_SIDE_KEY = "tide.week_side";
export const weekSide = (): "left" | "right" => (lsRead(WEEK_SIDE_KEY) === "left" ? "left" : "right");
