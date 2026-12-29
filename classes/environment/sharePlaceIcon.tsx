/** Where a shared display is for others: at its own place in the game world, or only a feed. */
import React from "react";
import { isWorldOriginKnown, subscribeWorldOriginKnown } from "../webxrShadowScene.ts";
import { Icon } from "./ui/icons.tsx";

export function SharePlaceIcon({ inWorld, size, color }: {
  /** Shared at its place in the game world, whenever this machine has a position there. */
  inWorld: boolean;
  size: number;
  color: string;
}) {
  const known = React.useSyncExternalStore(subscribeWorldOriginKnown, isWorldOriginKnown);
  return <Icon name={inWorld && known ? "axis" : "cast"} size={size} color={color} />;
}
