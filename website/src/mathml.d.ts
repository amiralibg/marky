import type { DetailedHTMLProps, HTMLAttributes } from "react";

// MathML is native in every current browser, but React's types leave it out.
type MathProps = DetailedHTMLProps<HTMLAttributes<HTMLElement>, HTMLElement> & {
  display?: "block" | "inline";
};
type MathTag = "math" | "mfrac" | "mi" | "mn" | "mo" | "mrow" | "msup" | "munderover";

declare module "react" {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace JSX {
    interface IntrinsicElements extends Record<MathTag, MathProps> {}
  }
}
