import { RankedTextSearch } from "../../utils/ranked-text-search.js";
import { compareCodeUnits } from "../core/ordering.js";
export type { RankedSearchResult as McpToolSearchResult } from "../../utils/ranked-text-search.js";

export interface McpToolSearchDocument {
  readonly description: string;
  readonly localName: string;
  readonly mcpServer: string;
  readonly mcpToolName: string;
}

export class McpToolSearch extends RankedTextSearch {
  constructor(documents: readonly McpToolSearchDocument[]) {
    super(
      documents.map((document) => ({
        name: document.localName,
        text: [
          document.localName,
          document.mcpServer,
          document.mcpToolName,
          document.description,
        ].join(" "),
      })),
      compareCodeUnits,
    );
  }
}
