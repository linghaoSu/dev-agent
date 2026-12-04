// Tree-shaken ECharts bundle, loaded on demand (dynamic import) so console
// pages that never render the dashboard don't pay for chart code.
import { BarChart, LineChart, PieChart } from "echarts/charts";
import {
  AriaComponent,
  GridComponent,
  LegendComponent,
  TooltipComponent,
} from "echarts/components";
import * as echarts from "echarts/core";
import { CanvasRenderer } from "echarts/renderers";

echarts.use([
  AriaComponent,
  BarChart,
  CanvasRenderer,
  GridComponent,
  LegendComponent,
  LineChart,
  PieChart,
  TooltipComponent,
]);

export type { EChartsCoreOption as EChartsOption, ECharts } from "echarts/core";
export const init = echarts.init;
export const getInstanceByDom = echarts.getInstanceByDom;
