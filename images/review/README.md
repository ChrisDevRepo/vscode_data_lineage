# Screenshot replacement review

Each row pairs the published image with its proposed replacement from the current VS Code extension. Click either image to inspect it at full resolution.

| Published | Proposed |
|---|---|
| [![Published executive summary graph](../viz-screenshot.png)](../viz-screenshot.png) | [![Current executive summary graph](viz-screenshot.png)](viz-screenshot.png) |
| [![Published one-level sales view trace and SQL](../viz-search-screenshot.png)](../viz-search-screenshot.png) | [![Current one-level sales view trace and SQL](viz-search-screenshot.png)](viz-search-screenshot.png) |
| [![Published fiscal-year AI preview and Copilot answer](../viz-ai-screenshot.png)](../viz-ai-screenshot.png) | [![Current fiscal-year AI preview and built-in Chat answer](viz-ai-screenshot.png)](viz-ai-screenshot.png) |

- **Executive summary** shows the 17 objects and 24 directed edges visible in the reference. The capture fixture reconstructs that diagram from the published image. The selected view is `prod.vExecutiveSummary`, with five incoming edges and one outgoing edge.
- **Trace and SQL** shows `Sales.vSalesPerson`, eight direct inputs in the `Person` schema, the search term `Sales` and the view definition. The capture loads those nine visible objects from the bundled AdventureWorks sample. The historical toolbar also reported totals for a larger background model.
- **Fiscal-year sales** shows five sources feeding `Sales.vSalesPersonSalesByFiscalYears`. The current Chat pane replays the calculation excerpt from the saved answer, including the subtotal and fiscal years 2002–2004. The graph and answer share one frame.

After approval, each proposed PNG can replace the same basename one directory up.
