/** Display copy only for verified Clarvy Studio entries, never a source of inventory. */
export const studioPluginLabels: ReadonlyMap<string, { title: string; description: string; tags: string[] }> = new Map([
  ["product-design", {
    title: "产品设计", description: "设计网页和应用，制作可交互原型。",
    tags: ["原型设计", "界面设计", "体验评审"],
  }],
  ["creative-production", {
    title: "创意画板", description: "规划海报、商品图与多版视觉方案。",
    tags: ["平面设计", "海报", "广告创意"],
  }],
  ["data-analytics", {
    title: "数据分析", description: "分析表格和指标，制作图表与看板。",
    tags: ["数据可视化", "Excel", "报表"],
  }],
  ["clarvy-svg-3d", {
    title: "矢量与三维设计", description: "制作可编辑 SVG、图标和三维场景。",
    tags: ["SVG", "3D", "矢量插画"],
  }],
]);
