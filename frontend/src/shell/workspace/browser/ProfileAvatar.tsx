// A BROWSER PROFILE'S AVATAR (D1741, SPEC BT-15): the first letter of its name
// on its colour, as Chrome's profile circle. The colours are the contract's
// fixed list, each drawn with a hue the app already has (tokens.css: the app
// icon palette; teal is the tints' `--series-5`) — no new colours.
import type { CSSProperties } from "react";

const HUE: Record<string, string> = {
  green: "var(--app-icon-green)",
  blue: "var(--app-icon-blue)",
  orange: "var(--app-icon-orange)",
  purple: "var(--app-icon-purple)",
  red: "var(--app-icon-red)",
  teal: "var(--series-5)",
  pink: "var(--app-icon-pink)",
  grey: "var(--app-icon-gray)",
};

/** The CSS colour a profile colour name is drawn with (grey for an unknown). */
export function profileHue(colour: string | null | undefined): string {
  return HUE[colour ?? ""] ?? HUE.grey;
}

/** The letter a name shows: its first, upper case ("?" for none). */
export function profileLetter(name: string): string {
  const first = Array.from(name.trim())[0];
  return first ? first.toLocaleUpperCase() : "?";
}

export function ProfileAvatar({
  name,
  colour,
  size = 20,
  className,
}: {
  name: string;
  colour: string | null | undefined;
  /** Its diameter in px. */
  size?: number;
  className?: string;
}) {
  const style = { "--profile-hue": profileHue(colour), "--profile-size": size + "px" } as CSSProperties;
  return (
    <span className={"browser-profile-avatar" + (className ? " " + className : "")} style={style} aria-hidden="true">
      {profileLetter(name)}
    </span>
  );
}
