import { StudioComposer as SharedComposer } from "@keir/authoring/studio";
import type { ComponentProps } from "react";

export default function StudioComposer(props: ComponentProps<typeof SharedComposer>) {
  return <SharedComposer {...props} label={props.label ?? "Message to Daymark assistant"} />;
}
