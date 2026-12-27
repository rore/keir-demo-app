import SharedComposer from "../../sdk/studio/StudioComposer";
import type { ComponentProps } from "react";

export default function StudioComposer(props: ComponentProps<typeof SharedComposer>) {
  return <SharedComposer {...props} label={props.label ?? "Message to Daymark assistant"} />;
}
