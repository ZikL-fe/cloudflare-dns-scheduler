import * as React from "react";
import { cn } from "cn";
import { Switch as SwitchPrimitive } from "radix-ui";

/**
 * shadcn/ui Switch, backed by the Radix Switch primitive.
 * The visual states are keyed off Radix's data-state attribute.
 */
function Switch({
  className,
  ...props
}: React.ComponentProps<typeof SwitchPrimitive.Root>) {
  return (
    <SwitchPrimitive.Root
      data-slot="switch"
      className={cn("tempo-switch", className)}
      {...props}
    >
      <SwitchPrimitive.Thumb
        data-slot="switch-thumb"
        className="tempo-switch-thumb"
      />
    </SwitchPrimitive.Root>
  );
}

export { Switch };
