import Gradient from "ink-gradient";
import { Box, Text } from "ink";
import type { ReactElement } from "react";
import { useTuiLayout } from "../layout/context.js";
import {
  measureWidth,
  renderAgentLogo,
  renderOhbabyLogo,
} from "../render/logo.js";
import { useTheme } from "../theme/index.js";

export function Logo(): ReactElement {
  const theme = useTheme();
  const layout = useTuiLayout();
  const lines = renderOhbabyLogo({ maxWidth: layout.contentWidth });
  const logo = lines.join("\n");
  const gap = lines.length > 1 ? 2 : 1;
  const agent = renderAgentLogo(
    layout.contentWidth - measureWidth(lines) - gap,
  );
  const gradientColors = [
    theme.brandTitle.primary,
    theme.brandTitle.secondary,
    theme.brandTitle.tertiary,
  ];
  const useGradient =
    lines.length > 1 && gradientColors.every((color) => color.startsWith("#"));

  return (
    <Box alignItems="flex-end" columnGap={gap} marginBottom={1}>
      <Box flexShrink={0}>
        {useGradient ? (
          <Gradient colors={gradientColors}>{logo}</Gradient>
        ) : (
          <Text color={theme.brandTitle.primary} bold>
            {logo}
          </Text>
        )}
      </Box>
      {agent.length > 0 ? (
        // A small word sits on the block letters' baseline, above their shadow row.
        <Box flexShrink={0} marginBottom={agent.length < lines.length ? 1 : 0}>
          <Text color={theme.text.dim}>{agent.join("\n")}</Text>
        </Box>
      ) : null}
    </Box>
  );
}
