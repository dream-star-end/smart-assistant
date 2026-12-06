import type { JSX } from "react";
import { cn } from "../../lib/utils";
import {
  detectOcCli,
  parseCodexTypeName,
  stripShellWrapperForDisplay,
  type ToolInput,
} from "./ProcessDisclosure";

/**
 * 展开态响应过程步骤条专用 Solar Bold Duotone 柔彩双色矢量图标（来源：Iconify Solar Icons, CC BY 4.0）。
 * 仅由懒加载的 processStageList.tsx 引入，零首屏包增量；
 * 颜色由 ./phaseTimeline.css 中的 `.oc-step-solar-*` 语义类统一控制（浅/深双主题自适应，组件内零硬编码色值）。
 */
export type ProcessSolarIconName =
  | "tool"
  | "thinking"
  | "swarm"
  | "command"
  | "read"
  | "edit"
  | "search"
  | "web"
  | "plan"
  | "goal"
  | "subtask"
  | "question"
  | "permission"
  | "warning"
  | "media"
  | "memory"
  | "plugin"
  | "skill";

type SolarPathSpec = readonly [d: string, flags?: number];
// flags 位掩码：1 = duotone (opacity 0.5)，2 = fillRule/clipRule evenodd

const STEP_SOLAR_PATHS: Record<ProcessSolarIconName, readonly SolarPathSpec[]> = {
  tool: [
    ["M17.7 9L19.5 7.2C19.8 7 20.2 6.9 20.6 7C20.9 7.1 21.2 7.5 21.2 7.8C21.4 9.7 20.6 11.5 19.2 12.7C17.7 13.9 15.8 14.2 14 13.7C13.6 13.5 12.7 13.7 11.5 14.8C10.5 15.8 11.3 16.6 10.4 17.6L7.5 20.4C6.4 21.5 4.7 21.5 3.6 20.4C2.5 19.3 2.5 17.6 3.6 16.5L6.4 13.6C7.4 12.7 8.2 13.5 9.2 12.5C10.3 11.3 10.5 10.4 10.3 10C9.8 8.2 10.1 6.3 11.3 4.8C12.5 3.4 14.3 2.6 16.2 2.8C16.5 2.8 16.9 3.1 17 3.4C17.1 3.8 17 4.2 16.8 4.5L15 6.3C14.2 7 14.2 8.3 15 9C15.7 9.8 17 9.8 17.7 9Z", 1],
    ["M6.4 18.5C6.4 18.9 6 19.3 5.5 19.3C5.1 19.3 4.7 18.9 4.7 18.5C4.7 18 5.1 17.6 5.5 17.6C6 17.6 6.4 18 6.4 18.5Z"],
  ],
  thinking: [
    ["M4 9.7C4 5.4 7.4 2 11.5 2C15.6 2 19 5.4 19 9.7C19 11.9 18 14 16.5 15.4C16 15.9 15.6 16.2 15.3 16.5C15.2 16.6 15.1 16.7 15 16.8C15 16.8 15 16.8 14.9 16.8C14.9 16.9 14.9 16.9 14.9 16.9C14.9 16.9 14.9 16.9 14.9 16.9C14.7 17.2 14.6 17.3 14.6 17.3C14.6 17.4 14.5 17.5 14.5 17.9C14.5 18 14.5 18.3 14.5 19V19C14.5 19.4 14.5 19.8 14.4 20.1C14.4 20.4 14.3 20.7 14.2 21C14 21.3 13.7 21.5 13.4 21.7C13.2 21.9 12.9 21.9 12.6 22C12.3 22 11.9 22 11.5 22H11.5H11.5H11.5C11.1 22 10.7 22 10.4 22C10.1 21.9 9.8 21.9 9.6 21.7C9.3 21.5 9 21.3 8.8 21C8.7 20.7 8.6 20.4 8.6 20.1C8.5 19.8 8.5 19.4 8.5 19L8.5 19C8.5 18.3 8.5 18 8.5 17.9C8.5 17.5 8.4 17.4 8.4 17.3C8.4 17.3 8.3 17.2 8.1 16.9C8.1 16.9 8.1 16.9 8.1 16.9C8.1 16.9 8.1 16.9 8.1 16.8C8 16.8 8 16.8 8 16.8C7.9 16.7 7.8 16.6 7.7 16.5C7.4 16.2 7 15.9 6.5 15.4C5 14 4 11.9 4 9.7Z", 1],
    ["M13.1 19.7H9.9C9.9 19.8 9.9 19.9 9.9 19.9C9.9 20.1 10 20.2 10 20.3C10.1 20.4 10.1 20.5 10.3 20.5C10.3 20.5 10.4 20.6 10.6 20.6C10.8 20.6 11.1 20.6 11.5 20.6C11.9 20.6 12.2 20.6 12.4 20.6C12.6 20.6 12.7 20.5 12.8 20.5C12.9 20.5 12.9 20.4 13 20.3C13 20.2 13.1 20.1 13.1 19.9C13.1 19.9 13.1 19.8 13.1 19.7Z"],
    ["M12.6 8.2C12.9 8.4 13 8.8 12.8 9.2L11.6 10.8H13C13.2 10.8 13.5 11 13.6 11.2C13.7 11.4 13.7 11.7 13.5 11.9L11.6 14.7C11.4 15 11 15.1 10.6 14.9C10.3 14.7 10.3 14.2 10.5 13.9L11.7 12.2H10.3C10 12.2 9.8 12.1 9.7 11.9C9.5 11.6 9.6 11.3 9.7 11.1L11.7 8.3C11.9 8 12.3 8 12.6 8.2Z"],
  ],
  swarm: [
    ["M7.5 7.5C12.5 2.6 18.5 .6 20.9 3.1C23.4 5.5 21.4 11.5 16.5 16.5C11.5 21.4 5.5 23.4 3.1 20.9C.6 18.5 2.6 12.5 7.5 7.5Z", 1],
    ["M3.1 3.1C5.5 .6 11.5 2.6 16.5 7.5C21.4 12.5 23.4 18.5 20.9 20.9C18.5 23.4 12.5 21.4 7.5 16.5C2.6 11.5 .6 5.5 3.1 3.1Z", 1],
    ["M12 9.5C13.4 9.5 14.5 10.6 14.5 12C14.5 13.4 13.4 14.5 12 14.5C10.6 14.5 9.5 13.4 9.5 12C9.5 10.6 10.6 9.5 12 9.5Z"],
  ],
  command: [
    ["M2 12C2 7.3 2 4.9 3.5 3.5C4.9 2 7.3 2 12 2C16.7 2 19.1 2 20.5 3.5C22 4.9 22 7.3 22 12C22 16.7 22 19.1 20.5 20.5C19.1 22 16.7 22 12 22C7.3 22 4.9 22 3.5 20.5C2 19.1 2 16.7 2 12Z", 1],
    ["M13.5 6.4C13.9 6.6 14.1 7 14 7.4L11.4 17C11.3 17.4 10.9 17.7 10.5 17.6C10.1 17.4 9.9 17 10 16.6L12.6 7C12.7 6.6 13.1 6.3 13.5 6.4Z"],
    ["M15 8.5C15.3 8.2 15.7 8.2 16 8.5L16.2 8.7C16.9 9.3 17.4 9.8 17.8 10.3C18.2 10.8 18.4 11.4 18.4 12C18.4 12.6 18.2 13.2 17.8 13.7C17.4 14.2 16.9 14.7 16.2 15.3L16 15.5C15.7 15.8 15.3 15.8 15 15.5C14.7 15.2 14.7 14.8 15 14.5L15.1 14.3C15.8 13.6 16.3 13.2 16.6 12.8C16.9 12.4 16.9 12.2 16.9 12C16.9 11.8 16.9 11.6 16.6 11.2C16.3 10.8 15.8 10.4 15.1 9.7L15 9.5C14.7 9.2 14.7 8.8 15 8.5Z"],
    ["M8 8.5C8.3 8.2 8.7 8.2 9 8.5C9.3 8.8 9.3 9.2 9 9.5L8.9 9.7C8.2 10.4 7.7 10.8 7.4 11.2C7.1 11.6 7.1 11.8 7.1 12C7.1 12.2 7.1 12.4 7.4 12.8C7.7 13.2 8.2 13.6 8.9 14.3L9 14.5C9.3 14.8 9.3 15.2 9 15.5C8.7 15.8 8.3 15.8 8 15.5L7.8 15.3C7.1 14.7 6.6 14.2 6.2 13.7C5.8 13.2 5.6 12.6 5.6 12C5.6 11.4 5.8 10.8 6.2 10.3C6.6 9.8 7.1 9.3 7.8 8.7L8 8.5Z"],
  ],
  read: [
    ["M3 10C3 6.2 3 4.3 4.2 3.2C5.3 2 7.2 2 11 2H13C16.8 2 18.7 2 19.8 3.2C21 4.3 21 6.2 21 10V14C21 17.8 21 19.7 19.8 20.8C18.7 22 16.8 22 13 22H11C7.2 22 5.3 22 4.2 20.8C3 19.7 3 17.8 3 14V10Z", 1],
    ["M13 15.3C13.4 15.3 13.8 15.6 13.8 16C13.8 16.4 13.4 16.8 13 16.8H8C7.6 16.8 7.3 16.4 7.3 16C7.3 15.6 7.6 15.3 8 15.3H13Z"],
    ["M16 11.3C16.4 11.3 16.8 11.6 16.8 12C16.8 12.4 16.4 12.8 16 12.8H8C7.6 12.8 7.3 12.4 7.3 12C7.3 11.6 7.6 11.3 8 11.3H16Z"],
    ["M16 7.3C16.4 7.3 16.8 7.6 16.8 8C16.8 8.4 16.4 8.8 16 8.8H8C7.6 8.8 7.3 8.4 7.3 8C7.3 7.6 7.6 7.3 8 7.3H16Z"],
  ],
  edit: [
    ["M20 21.2C20.4 21.2 20.8 21.6 20.8 22C20.8 22.4 20.4 22.7 20 22.7H4C3.6 22.7 3.3 22.4 3.3 22C3.3 21.6 3.6 21.2 4 21.2H20Z", 1],
    ["M14.6 2.9C15.9 1.7 17.9 1.7 19.1 2.9C20.3 4.2 20.3 6.1 19.1 7.4L18.4 8.1C18.3 8.1 18.3 8.1 18.3 8.1C17.5 7.8 16.5 7.3 15.6 6.4C14.7 5.5 14.2 4.5 14 3.7C13.9 3.7 13.9 3.7 13.9 3.6L14.6 2.9Z", 1],
    ["M14 3.6L13.9 3.6C13.9 3.7 13.9 3.7 14 3.7C14.2 4.5 14.7 5.5 15.6 6.4C16.5 7.3 17.5 7.8 18.3 8.1C18.3 8.1 18.3 8.1 18.4 8.1L11.5 14.9C11.1 15.4 10.8 15.6 10.6 15.8C10.3 16.1 9.9 16.3 9.6 16.4C9.3 16.6 9 16.7 8.4 16.9L5.1 18C4.8 18.1 4.5 18 4.2 17.8C4 17.5 3.9 17.2 4 16.9L5.1 13.6C5.3 13 5.4 12.7 5.6 12.4C5.7 12.1 5.9 11.7 6.2 11.4C6.4 11.2 6.6 10.9 7.1 10.5L14 3.6Z"],
  ],
  search: [
    ["M20.3 11.2a9.2 9.2 0 1 1-18.3 0a9.2 9.2 0 0 1 18.3 0", 1],
    ["m17.1 18.1l3.7 3.7a.723.7 0 0 0 1-1L18.1 17.1a9 9 0 0 1-1 1"],
  ],
  web: [
    ["M2 11.3C2.4 6.1 6.7 2 12 2C11.2 2 10.4 2.4 9.8 2.9C9.2 3.5 8.7 4.2 8.3 5.2C7.9 6.1 7.5 7.2 7.3 8.3C7.2 9.3 7 10.2 7 11.3H2ZM2 12.8H7C7 13.8 7.2 14.7 7.3 15.7C7.5 16.8 7.9 17.9 8.3 18.8C8.7 19.8 9.2 20.5 9.8 21.1C10.4 21.6 11.2 22 12 22C6.7 22 2.4 17.9 2 12.8Z", 2],
    ["M12 2C12.8 2 13.6 2.4 14.2 2.9C14.8 3.5 15.3 4.2 15.7 5.2C16.1 6.1 16.4 7.2 16.7 8.3C16.8 9.3 17 10.2 17 11.3H22C21.6 6.1 17.3 2 12 2Z"],
    ["M16.7 15.7C16.4 16.8 16.1 17.9 15.7 18.8C15.3 19.8 14.8 20.5 14.2 21.1C13.6 21.6 12.8 22 12 22C17.3 22 21.6 17.9 22 12.8H17C17 13.8 16.8 14.7 16.7 15.7Z"],
    ["M12 3.4C11.7 3.4 11.4 3.5 11 3.9C10.5 4.3 10.1 4.9 9.8 5.7C9.4 6.5 9.1 7.5 8.9 8.6C8.7 9.4 8.6 10.3 8.6 11.3H15.4C15.4 10.3 15.3 9.4 15.1 8.6C14.9 7.5 14.6 6.5 14.2 5.7C13.9 4.9 13.5 4.3 13 3.9C12.6 3.5 12.3 3.4 12 3.4Z", 1],
    ["M8.9 15.4C9.1 16.5 9.4 17.5 9.8 18.3C10.1 19.1 10.5 19.7 11 20.1C11.4 20.5 11.7 20.6 12 20.6C12.3 20.6 12.6 20.5 13 20.1C13.5 19.7 13.9 19.1 14.2 18.3C14.6 17.5 14.9 16.5 15.1 15.4C15.3 14.6 15.4 13.7 15.4 12.8H8.6C8.6 13.7 8.7 14.6 8.9 15.4Z", 1],
  ],
  plan: [
    ["M2 12C2 7.3 2 4.9 3.5 3.5C4.9 2 7.3 2 12 2C16.7 2 19.1 2 20.5 3.5C22 4.9 22 7.3 22 12C22 16.7 22 19.1 20.5 20.5C19.1 22 16.7 22 12 22C7.3 22 4.9 22 3.5 20.5C2 19.1 2 16.7 2 12Z", 1],
    ["M10.5 7.5C10.8 7.2 10.8 6.7 10.5 6.5C10.2 6.2 9.7 6.2 9.5 6.5L7.1 8.9L6.5 8.3C6.3 8 5.8 8 5.5 8.3C5.2 8.5 5.2 9 5.5 9.3L6.6 10.5C6.7 10.7 6.9 10.8 7.1 10.8C7.3 10.8 7.5 10.7 7.7 10.5L10.5 7.5Z"],
    ["M13 8.3C12.6 8.3 12.3 8.6 12.3 9C12.3 9.4 12.6 9.8 13 9.8H18C18.4 9.8 18.8 9.4 18.8 9C18.8 8.6 18.4 8.3 18 8.3H13Z"],
    ["M10.5 14.5C10.8 14.2 10.8 13.7 10.5 13.5C10.2 13.2 9.7 13.2 9.5 13.5L7.1 15.9L6.5 15.3C6.3 15 5.8 15 5.5 15.3C5.2 15.5 5.2 16 5.5 16.3L6.6 17.5C6.7 17.7 6.9 17.8 7.1 17.8C7.3 17.8 7.5 17.7 7.7 17.5L10.5 14.5Z"],
    ["M13 15.3C12.6 15.3 12.3 15.6 12.3 16C12.3 16.4 12.6 16.8 13 16.8H18C18.4 16.8 18.8 16.4 18.8 16C18.8 15.6 18.4 15.3 18 15.3H13Z"],
  ],
  goal: [
    ["M22 12C22 17.5 17.5 22 12 22C6.5 22 2 17.5 2 12C2 6.5 6.5 2 12 2C17.5 2 22 6.5 22 12Z", 1],
    ["M12 18.3C12.4 18.3 12.8 18.6 12.8 19V22C12.5 22 12.3 22 12 22C11.7 22 11.5 22 11.3 22V19C11.3 18.6 11.6 18.3 12 18.3Z"],
    ["M12 9.3C12.4 9.3 12.8 9.6 12.8 10V11.3H14C14.4 11.3 14.8 11.6 14.8 12C14.8 12.4 14.4 12.8 14 12.8H12.8V14C12.8 14.4 12.4 14.8 12 14.8C11.6 14.8 11.3 14.4 11.3 14V12.8H10C9.6 12.8 9.3 12.4 9.3 12C9.3 11.6 9.6 11.3 10 11.3H11.3V10C11.3 9.6 11.6 9.3 12 9.3Z"],
    ["M5 11.3C5.4 11.3 5.8 11.6 5.8 12C5.8 12.4 5.4 12.8 5 12.8H2C2 12.5 2 12.3 2 12C2 11.7 2 11.5 2 11.3H5Z"],
    ["M22 11.3C22 11.5 22 11.7 22 12C22 12.3 22 12.5 22 12.8H19C18.6 12.8 18.3 12.4 18.3 12C18.3 11.6 18.6 11.3 19 11.3H22Z"],
    ["M12 2C12.3 2 12.5 2 12.8 2V5C12.8 5.4 12.4 5.8 12 5.8C11.6 5.8 11.3 5.4 11.3 5V2C11.5 2 11.7 2 12 2Z"],
  ],
  subtask: [
    ["M9.2 9.2C9.2 9.1 9.3 9.1 9.6 9C10 9 10.4 9 11.1 9H12.9C13.6 9 14 9 14.4 9C14.7 9.1 14.8 9.1 14.8 9.2C14.9 9.2 14.9 9.3 15 9.6C15 10 15 10.4 15 11.1V12.9C15 13.6 15 14 15 14.4C14.9 14.7 14.9 14.8 14.8 14.8C14.8 14.9 14.7 14.9 14.4 15C14 15 13.6 15 12.9 15H11.1C10.4 15 10 15 9.6 15C9.3 14.9 9.2 14.9 9.2 14.8C9.1 14.8 9.1 14.7 9 14.4C9 14 9 13.6 9 12.9V11.1C9 10.4 9 10 9 9.6C9.1 9.3 9.1 9.2 9.2 9.2Z", 1],
    ["M11.8 9.7C12.1 9.4 12.5 9.3 12.8 9.6C13.1 9.8 13.2 10.2 13 10.5L12.4 11.3H12.9C13.2 11.3 13.4 11.4 13.6 11.7C13.7 11.9 13.6 12.2 13.5 12.4L12.2 14.3C11.9 14.6 11.5 14.7 11.2 14.4C10.9 14.2 10.8 13.8 11 13.5L11.6 12.7H11.1C10.8 12.7 10.6 12.6 10.4 12.3C10.3 12.1 10.4 11.8 10.5 11.6L11.8 9.7Z"],
    ["M14.8 2C15.2 2 15.5 2.3 15.5 2.7V5.5C15.5 5.5 15.5 5.6 15.5 5.6C16.4 5.7 17.1 5.9 17.6 6.4C18.1 6.9 18.3 7.6 18.4 8.5C18.4 8.5 18.5 8.5 18.5 8.5H21.3C21.7 8.5 22 8.8 22 9.2C22 9.6 21.7 9.9 21.3 9.9H18.5C18.5 10.3 18.5 10.8 18.5 11.3H21.3C21.7 11.3 22 11.6 22 12C22 12.4 21.7 12.7 21.3 12.7H18.5C18.5 13.2 18.5 13.7 18.5 14.1H21.3C21.7 14.1 22 14.4 22 14.8C22 15.2 21.7 15.5 21.3 15.5H18.5C18.5 15.5 18.4 15.5 18.4 15.5C18.3 16.4 18.1 17.1 17.6 17.6C17.1 18.1 16.4 18.3 15.5 18.4C15.5 18.4 15.5 18.5 15.5 18.5V21.3C15.5 21.7 15.2 22 14.8 22C14.4 22 14.1 21.7 14.1 21.3V18.5C13.7 18.5 13.2 18.5 12.7 18.5V21.3C12.7 21.7 12.4 22 12 22C11.6 22 11.3 21.7 11.3 21.3V18.5C10.8 18.5 10.3 18.5 9.9 18.5V21.3C9.9 21.7 9.6 22 9.2 22C8.8 22 8.5 21.7 8.5 21.3V18.5C8.5 18.5 8.5 18.4 8.5 18.4C7.6 18.3 6.9 18.1 6.4 17.6C5.9 17.1 5.7 16.4 5.6 15.5C5.6 15.5 5.5 15.5 5.5 15.5H2.7C2.3 15.5 2 15.2 2 14.8C2 14.4 2.3 14.1 2.7 14.1H5.5C5.5 13.7 5.5 13.2 5.5 12.7H2.7C2.3 12.7 2 12.4 2 12C2 11.6 2.3 11.3 2.7 11.3H5.5C5.5 10.8 5.5 10.3 5.5 9.9H2.7C2.3 9.9 2 9.6 2 9.2C2 8.8 2.3 8.5 2.7 8.5H5.5C5.5 8.5 5.6 8.5 5.6 8.5C5.7 7.6 5.9 6.9 6.4 6.4C6.9 5.9 7.6 5.7 8.5 5.6C8.5 5.6 8.5 5.5 8.5 5.5V2.7C8.5 2.3 8.8 2 9.2 2C9.6 2 9.9 2.3 9.9 2.7V5.5C10.3 5.5 10.8 5.5 11.3 5.5V2.7C11.3 2.3 11.6 2 12 2C12.4 2 12.7 2.3 12.7 2.7V5.5C13.2 5.5 13.7 5.5 14.1 5.5V2.7C14.1 2.3 14.4 2 14.8 2ZM11 7.6C10.4 7.6 9.9 7.6 9.4 7.6C9 7.7 8.5 7.8 8.2 8.2C7.8 8.5 7.7 9 7.6 9.4C7.6 9.9 7.6 10.4 7.6 11V13C7.6 13.6 7.6 14.1 7.6 14.6C7.7 15 7.8 15.5 8.2 15.8C8.5 16.2 9 16.3 9.4 16.4C9.9 16.4 10.4 16.4 11 16.4H13C13.6 16.4 14.1 16.4 14.6 16.4C15 16.3 15.5 16.2 15.8 15.8C16.2 15.5 16.3 15 16.4 14.6C16.4 14.1 16.4 13.6 16.4 13V11C16.4 10.4 16.4 9.9 16.4 9.4C16.3 9 16.2 8.5 15.8 8.2C15.5 7.8 15 7.7 14.6 7.6C14.1 7.6 13.6 7.6 13 7.6H11Z", 2],
  ],
  question: [
    ["M12 23C18.1 23 23 18.1 23 12C23 5.9 18.1 1 12 1C5.9 1 1 5.9 1 12C1 13.8 1.4 15.4 2.1 16.9C2.3 17.3 2.4 17.7 2.3 18.2L1.6 20.6C1.4 21.7 2.3 22.6 3.4 22.4L5.8 21.7C6.3 21.6 6.7 21.7 7.1 21.9C8.6 22.6 10.2 23 12 23Z", 1],
    ["M10.9 12C10.9 12.6 11.4 13.1 12 13.1C12.6 13.1 13.1 12.6 13.1 12C13.1 11.4 12.6 10.9 12 10.9C11.4 10.9 10.9 11.4 10.9 12Z"],
    ["M6.5 12C6.5 12.6 7 13.1 7.6 13.1C8.2 13.1 8.7 12.6 8.7 12C8.7 11.4 8.2 10.9 7.6 10.9C7 10.9 6.5 11.4 6.5 12Z"],
    ["M15.3 12C15.3 12.6 15.8 13.1 16.4 13.1C17 13.1 17.5 12.6 17.5 12C17.5 11.4 17 10.9 16.4 10.9C15.8 10.9 15.3 11.4 15.3 12Z"],
  ],
  permission: [
    ["M3.4 5.1C3 5.6 3 7.2 3 10.4V12C3 17.6 7.2 20.4 9.9 21.5C10.6 21.8 11 22 12 22C13 22 13.4 21.8 14.1 21.5C16.8 20.4 21 17.6 21 12V10.4C21 7.2 21 5.6 20.6 5.1C20.2 4.5 18.7 4 15.7 3L15.2 2.8C13.6 2.3 12.8 2 12 2C11.2 2 10.4 2.3 8.8 2.8L8.3 3C5.3 4 3.8 4.5 3.4 5.1Z", 1],
    ["M15.1 10.5C15.3 10.2 15.3 9.7 15 9.4C14.7 9.2 14.2 9.2 13.9 9.5L10.9 12.9L10.1 11.9C9.8 11.6 9.3 11.6 9 11.8C8.7 12.1 8.7 12.6 8.9 12.9L10.4 14.5C10.5 14.7 10.7 14.8 10.9 14.8C11.1 14.8 11.3 14.7 11.5 14.5L15.1 10.5Z"],
  ],
  warning: [
    ["M12 3C9.7 3 8.2 5.6 5.3 10.8L4.9 11.4C2.5 15.7 1.3 17.9 2.4 19.4C3.5 21 6.2 21 11.6 21H12.4C17.8 21 20.5 21 21.6 19.4C22.7 17.9 21.5 15.7 19.1 11.4L18.7 10.8C15.8 5.6 14.3 3 12 3Z", 1],
    ["M12 7.3C12.4 7.3 12.8 7.6 12.8 8V13C12.8 13.4 12.4 13.8 12 13.8C11.6 13.8 11.3 13.4 11.3 13V8C11.3 7.6 11.6 7.3 12 7.3Z"],
    ["M12 17C12.6 17 13 16.6 13 16C13 15.4 12.6 15 12 15C11.4 15 11 15.4 11 16C11 16.6 11.4 17 12 17Z"],
  ],
  media: [
    ["M18.5 10.8C18.5 11.6 17.9 12.2 17.1 12.2C16.3 12.2 15.7 11.6 15.7 10.8C15.7 10.1 16.3 9.5 17.1 9.5C17.9 9.5 18.5 10.1 18.5 10.8Z"],
    ["M18 6.3C17 6.1 15.6 6.1 13.9 6.1H10.1C8.4 6.1 7 6.1 6 6.3C4.9 6.4 4 6.7 3.3 7.4C2.6 8.1 2.3 8.9 2.1 9.9C2 11 2 12.3 2 13.9V14C2 15.6 2 16.9 2.1 18C2.3 19 2.6 19.8 3.3 20.5C4 21.2 4.9 21.5 6 21.6C7 21.7 8.4 21.7 10.1 21.7H13.9C15.6 21.7 17 21.7 18 21.6C19.1 21.5 20 21.2 20.7 20.5C21.4 19.8 21.7 19 21.9 18C22 16.9 22 15.6 22 14V13.9C22 12.3 22 11 21.9 9.9C21.7 8.9 21.4 8.1 20.7 7.4C20 6.7 19.1 6.4 18 6.3ZM6.1 7.6C5.2 7.7 4.7 8 4.3 8.3C3.9 8.7 3.7 9.2 3.5 10.1C3.4 10.8 3.4 11.7 3.4 12.9L3.9 12.5C5 11.6 6.7 11.6 7.7 12.6L11.7 16.5C12.1 16.9 12.8 16.9 13.2 16.6L13.5 16.4C14.8 15.5 16.6 15.6 17.8 16.7L20.2 18.7C20.3 18.5 20.4 18.2 20.5 17.8C20.6 16.9 20.6 15.6 20.6 13.9C20.6 12.2 20.6 11 20.5 10.1C20.3 9.2 20.1 8.7 19.7 8.3C19.3 8 18.8 7.7 17.9 7.6C16.9 7.5 15.6 7.5 13.9 7.5H10.1C8.4 7.5 7.1 7.5 6.1 7.6Z", 2],
    ["M17.1 3.4C16.2 3.2 15.1 3.2 13.8 3.3H10.7C9.3 3.2 8.2 3.2 7.4 3.4C6.5 3.5 5.7 3.7 5.1 4.3C4.8 4.6 4.6 5 4.4 5.4C4.9 5.2 5.5 5 6.1 5C7.2 4.8 8.6 4.8 10.3 4.8H14.3C16 4.8 17.4 4.8 18.5 5C19 5 19.5 5.1 20 5.3C19.8 4.9 19.6 4.6 19.3 4.3C18.7 3.7 18 3.5 17.1 3.4Z", 1],
  ],
  memory: [
    ["M20 18C20 20.2 16.4 22 12 22C7.6 22 4 20.2 4 18V6C4 8.2 7.6 10 12 10C16.4 10 20 8.2 20 6V18Z", 1],
    ["M12 2C16.4 2 20 3.8 20 6C20 8.2 16.4 10 12 10C7.6 10 4 8.2 4 6C4 3.8 7.6 2 12 2Z"],
    ["M20 12C20 14.2 16.4 16 12 16C7.6 16 4 14.2 4 12V6C4 8.2 7.6 10 12 10C16.4 10 20 8.2 20 6V12Z", 1],
  ],
  plugin: [
    ["M7.6 15C8.7 15 9.2 15 9.6 15.2C10.2 15.4 10.6 15.9 10.8 16.4C11 16.9 11 17.4 11 18.5C11 19.6 11 20.1 10.8 20.6C10.6 21.1 10.2 21.6 9.6 21.8C9.2 22 8.7 22 7.6 22H5.4C4.3 22 3.8 22 3.4 21.8C2.8 21.6 2.4 21.1 2.2 20.6C2 20.1 2 19.6 2 18.5C2 17.4 2 16.9 2.2 16.4C2.4 15.9 2.8 15.4 3.4 15.2C3.8 15 4.3 15 5.4 15H7.6Z", 1],
    ["M17.5 11C19.6 11 20.7 11 21.3 11.6C22 12.3 22 13.3 22 15.4V17.6C22 19.7 22 20.7 21.3 21.4C20.7 22 19.6 22 17.5 22C15.4 22 14.3 22 13.7 21.4C13 20.7 13 19.7 13 17.6V15.4C13 13.3 13 12.3 13.7 11.6C14.3 11 15.4 11 17.5 11Z", 1],
    ["M6.5 2C8.6 2 9.7 2 10.3 2.6C11 3.3 11 4.3 11 6.4V8.6C11 10.7 11 11.7 10.3 12.4C9.7 13 8.6 13 6.5 13C4.4 13 3.3 13 2.7 12.4C2 11.7 2 10.7 2 8.6V6.4C2 4.3 2 3.3 2.7 2.6C3.3 2 4.4 2 6.5 2Z"],
    ["M18.6 2C19.7 2 20.2 2 20.6 2.2C21.2 2.4 21.6 2.9 21.8 3.4C22 3.9 22 4.4 22 5.5C22 6.6 22 7.1 21.8 7.6C21.6 8.1 21.2 8.6 20.6 8.8C20.2 9 19.7 9 18.6 9H16.4C15.3 9 14.8 9 14.4 8.8C13.8 8.6 13.4 8.1 13.2 7.6C13 7.1 13 6.6 13 5.5C13 4.4 13 3.9 13.2 3.4C13.4 2.9 13.8 2.4 14.4 2.2C14.8 2 15.3 2 16.4 2H18.6Z"],
  ],
  skill: [
    ["M10.1 7.9C11.2 6 11.7 5 12.5 5C13.3 5 13.8 6 14.9 7.9L15.2 8.4C15.5 8.9 15.7 9.2 15.9 9.4C16.1 9.6 16.4 9.6 17 9.8L17.6 9.9C19.7 10.4 20.7 10.6 21 11.4C21.2 12.2 20.5 13 19.1 14.7L18.7 15.1C18.3 15.6 18.1 15.9 18 16.2C17.9 16.4 17.9 16.8 18 17.4L18.1 18C18.3 20.2 18.4 21.3 17.7 21.8C17.1 22.3 16.1 21.8 14.1 20.9L13.6 20.7C13.1 20.4 12.8 20.3 12.5 20.3C12.2 20.3 11.9 20.4 11.4 20.7L10.9 20.9C8.9 21.8 7.9 22.3 7.3 21.8C6.6 21.3 6.7 20.2 6.9 18L7 17.4C7.1 16.8 7.1 16.4 7 16.2C6.9 15.9 6.7 15.6 6.3 15.1L5.9 14.7C4.5 13 3.8 12.2 4 11.4C4.3 10.6 5.3 10.4 7.4 9.9L8 9.8C8.6 9.6 8.9 9.6 9.1 9.4C9.3 9.2 9.5 8.9 9.8 8.4L10.1 7.9Z"],
    ["M4.9 2.5C4.9 2.4 5.1 2.4 5.1 2.5C5.3 3 5.5 3.7 5.9 4.1C6.3 4.5 7 4.7 7.5 4.9C7.6 4.9 7.6 5.1 7.5 5.1C7 5.3 6.3 5.5 5.9 5.9C5.5 6.3 5.3 7 5.1 7.5C5.1 7.6 4.9 7.6 4.9 7.5C4.7 7 4.5 6.3 4.1 5.9C3.7 5.5 3 5.3 2.5 5.1C2.4 5.1 2.4 4.9 2.5 4.9C3 4.7 3.7 4.5 4.1 4.1C4.5 3.7 4.7 3 4.9 2.5Z", 1],
    ["M19 3.2C19.4 3.2 19.7 3.6 19.7 4V4.2H20C20.4 4.2 20.7 4.6 20.7 5C20.7 5.4 20.4 5.7 20 5.7H19.7V6C19.7 6.4 19.4 6.7 19 6.7C18.6 6.7 18.2 6.4 18.2 6V5.7H18C17.6 5.7 17.2 5.4 17.2 5C17.2 4.6 17.6 4.2 18 4.2H18.2V4C18.2 3.6 18.6 3.2 19 3.2Z", 1],
  ],
};

const STEP_TONE_CLASS: Partial<Record<ProcessSolarIconName, string>> = {
  edit: "oc-solar-newChat",
  read: "oc-solar-library",
  thinking: "oc-solar-library",
  plan: "oc-solar-tasks",
  permission: "oc-solar-tasks",
  swarm: "oc-solar-plugins",
  subtask: "oc-solar-plugins",
  plugin: "oc-solar-plugins",
  skill: "oc-solar-skills",
  warning: "oc-solar-skills",
  web: "oc-solar-sites",
  command: "oc-solar-sites",
  goal: "oc-solar-experts",
  question: "oc-step-solar-search",
};

export function ProcessSolarIcon({
  name,
  size = 15,
  className,
}: {
  name: ProcessSolarIconName;
  size?: number;
  className?: string;
}): JSX.Element {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      data-solar-step={name}
      className={cn("oc-step-solar-icon shrink-0", `oc-step-solar-${name}`, STEP_TONE_CLASS[name], className)}
    >
      {STEP_SOLAR_PATHS[name].map(([d, flags = 0], idx) => (
        <path
          key={idx}
          fill="currentColor"
          d={d}
          opacity={flags & 1 ? 0.5 : undefined}
          fillRule={flags & 2 ? "evenodd" : undefined}
          clipRule={flags & 2 ? "evenodd" : undefined}
        />
      ))}
    </svg>
  );
}

const SWARM_TOKENS = new Set([
  "swarm",
  "swarmboard",
  "swarm_board",
  "swarmmanage",
  "swarm_manage",
  "swarmpost",
  "swarm_post",
  "swarmreadboard",
  "swarm_read_board",
  "swarmwait",
  "swarm_wait",
  "post_message",
  "read_board",
]);

const SUBTASK_TOKENS = new Set([
  "task",
  "agent",
  "taskoutput",
  "task_output",
  "taskstop",
  "task_stop",
  "delegate_task",
  "delegate_tasks",
  "delegate_wait",
  "send_to_agent",
  "invoke_subagent",
  "define_subagent",
  "ask_gpt55_codex",
  "subagentactivity",
]);

const QUESTION_TOKENS = new Set([
  "askuserquestion",
  "ask_user_question",
  "ask_user",
  "request_user_input",
  "present_options",
]);

const PERMISSION_TOKENS = new Set([
  "present_task_approval",
  "request_review",
  "consult_advisor",
  "permission",
]);

const PLAN_TOKENS = new Set([
  "todowrite",
  "todo_write",
  "enterplanmode",
  "enter_plan_mode",
  "exitplanmode",
  "exit_plan_mode",
  "plan",
  "update_steps",
  "cronlist",
  "croncreate",
  "crondelete",
  "create_reminder",
  "list_reminders",
  "update_reminder",
  "delete_reminder",
  "task_create",
  "task_update",
  "task_comment",
  "task_list",
  "task_get",
  "task_approve",
]);

const WEB_TOKENS = new Set([
  "webfetch",
  "web_fetch",
  "websearch",
  "web_search",
  "search_web",
]);

const SEARCH_TOKENS = new Set([
  "grep",
  "glob",
  "search",
  "mcpsearch",
  "mcp_search",
  "search_tool",
  "searchextratools",
  "search_extra_tools",
  "oc_grep",
  "oc_glob",
  "project_search",
  "semantic_search",
  "semanticsearch",
  "glob_file_search",
  "globfilesearch",
  "list_dir",
  "find_by_name",
  "grep_search",
  "scansci_pdf_search",
]);

const READ_TOKENS = new Set([
  "read",
  "view",
  "read_file",
  "view_file",
  "view_file_outline",
  "view_code_item",
  "web_context_parse_file",
]);

const EDIT_TOKENS = new Set([
  "edit",
  "write",
  "multiedit",
  "multi_edit",
  "notebookedit",
  "notebook_edit",
  "edit_file",
  "write_file",
  "write_to_file",
  "replace_file_content",
  "multi_replace_file_content",
  "patch",
  "apply_patch",
]);

const COMMAND_TOKENS = new Set([
  "bash",
  "shell",
  "exec",
  "sh",
  "oc_bash",
  "run_terminal_command",
  "run_terminal_cmd",
  "run_command",
  "command_status",
]);

const PLUGIN_TOKENS = new Set([
  "use_tool",
  "executeextratool",
  "execute_extra_tool",
  "call_mcp_tool",
  "list_resources",
  "read_resource",
  "list_mcp_resources",
  "list_mcp_resource_templates",
  "mcptoolcall",
]);

const MEMORY_TOKENS = new Set([
  "memory",
  "archival_add",
  "archival_search",
  "archival_delete",
  "session_search",
]);

const CAT_WRITE_RE = /(?:^|[^0-9&<>])>>?\s*[^\s&|>]/;

function parseMcpParts(name: string): { server: string; op: string } | null {
  if (!name.startsWith("mcp__")) return null;
  const rest = name.slice(5);
  const idx = rest.indexOf("__");
  if (idx < 0) return { server: rest.toLowerCase(), op: "" };
  return { server: rest.slice(0, idx).toLowerCase(), op: rest.slice(idx + 2).toLowerCase() };
}

function commandOfInput(input?: ToolInput): string {
  if (!input) return "";
  if (typeof input.command === "string") return input.command;
  if (typeof input.CommandLine === "string") return input.CommandLine;
  if (typeof input.cmd === "string") return input.cmd;
  return "";
}

function filePathOfInput(input?: ToolInput): string {
  if (!input) return "";
  if (typeof input.file_path === "string") return input.file_path;
  if (typeof input.path === "string") return input.path;
  if (typeof input.Path === "string") return input.Path;
  return "";
}

function isMemoryPath(path: string): boolean {
  if (!path) return false;
  return (
    /(^|\/)\.openclaude\/agents\/[^/]+\/memory\//.test(path) ||
    /(^|\/)\.openclaude\/agents\/[^/]+\/MEMORY\.md$/.test(path) ||
    /(^|\/)\.openclaude\/user\.md$/i.test(path)
  );
}

function shellHeadBin(cmd: string): string {
  const token = cmd.trim().split(/\s+/)[0] ?? "";
  const base = token.split("/").pop() ?? token;
  return base.replace(/^['"]|['"]$/g, "").toLowerCase();
}

function ocCliSolarKind(cli: string, cmd: string): ProcessSolarIconName {
  if (cli === "oc-web" || cli === "oc-web-context" || cli === "oc-browser") return "web";
  if (cli === "oc-minimax" || cli === "mmx" || cli === "oc-poster" || cli === "oc-slides") return "media";
  if (cli === "oc-memory") {
    if (/\boc-memory\s+delegate(?:-wait|-tasks)?\b/i.test(cmd)) return "subtask";
    return "memory";
  }
  if (cli === "oc-ingest") return "memory";
  if (cli === "oc-task") return "plan";
  if (cli === "oc-skill" || cli === "oc-market") return "skill";
  if (cli === "oc-connect" || cli === "oc-plugin" || cli === "ths") return "plugin";
  if (cli === "oc-lit" || cli === "oc-rank") return "search";
  if (cli === "oc-report" || cli === "oc-xlsx" || cli === "oc-pdf" || cli === "oc-docx") return "edit";
  if (cli === "oc-cite" || cli === "oc-litrag") return "read";
  return "command";
}

/**
 * 将工具名 / 参数 / 中文语义标签精准映射为 18 枚 Solar 柔彩双色步骤图标之一。
 */
export function resolveToolSolarKind(
  toolName: string,
  input?: ToolInput,
  label?: string,
): ProcessSolarIconName {
  const rawName = (toolName ?? "").trim();
  const lowerName = rawName.toLowerCase();
  const labelStr = (label ?? "").trim();
  const mcp = parseMcpParts(rawName);
  const codexType = parseCodexTypeName(rawName);
  const token = (mcp?.op || codexType || rawName).replace(/-/g, "_").toLowerCase();
  const inputType = typeof input?.type === "string" ? input.type : "";
  const rawCmd = commandOfInput(input);
  const cmd = rawCmd ? stripShellWrapperForDisplay(rawCmd).trim() : "";
  const cli = cmd ? detectOcCli(cmd) : null;
  const filePath = filePathOfInput(input);

  // 1. 蜂群协作优先
  if (SWARM_TOKENS.has(token) || lowerName.startsWith("swarm") || labelStr.includes("蜂群") || labelStr.includes("讨论板")) {
    return "swarm";
  }

  // 2. 记忆写入与记忆工具
  if (
    MEMORY_TOKENS.has(token) ||
    isMemoryPath(filePath) ||
    labelStr.includes("记忆") ||
    labelStr.includes("归档") ||
    labelStr.includes("资料入库")
  ) {
    return "memory";
  }

  // 3. 技能工具
  if (token === "skill" || token.startsWith("skill_") || labelStr.includes("技能")) {
    return "skill";
  }

  // 4. 网页与浏览器工具（先于 media 判断，确保 oc-browser / browser_* 统一归 web）
  if (
    WEB_TOKENS.has(token) ||
    mcp?.server === "browser" ||
    mcp?.server === "web-context" ||
    token.startsWith("browser_") ||
    token.startsWith("web_context_")
  ) {
    return "web";
  }

  // 5. 媒体生成与视觉理解
  if (
    codexType === "imageGeneration" ||
    codexType === "imageView" ||
    inputType === "imageGeneration" ||
    mcp?.server === "minimax-media" ||
    mcp?.server === "minimax-vision" ||
    mcp?.server === "openclaude-vision" ||
    /(?:^|_)(?:image|video|audio|music|voice|speech|poster|imagegen)(?:$|_)/.test(token) ||
    /图片|视频|音频|音乐|语音|音色|海报|媒体/.test(labelStr)
  ) {
    return "media";
  }

  // 6. Shell 包装中的 oc-* CLI 优先按领域映射
  if (cli) {
    return ocCliSolarKind(cli, cmd);
  }

  // 7. 目标 / 提问 / 审批授权 / 计划 / 子任务
  if (token === "goal" || lowerName.includes("goal") || labelStr.includes("目标")) {
    return "goal";
  }
  if (QUESTION_TOKENS.has(token) || /提问|问答|选项卡/.test(labelStr)) {
    return "question";
  }
  if (PERMISSION_TOKENS.has(token) || lowerName.includes("permission") || /审批|授权|质量审查|顾问/.test(labelStr)) {
    return "permission";
  }
  if (PLAN_TOKENS.has(token) || token.startsWith("task_") || /计划|任务列表|任务单|任务面板|定时任务|提醒/.test(labelStr)) {
    return "plan";
  }
  if (SUBTASK_TOKENS.has(token) || token.startsWith("delegate_") || /子任务|委派|委托|子代理|子 Agent/.test(labelStr)) {
    return "subtask";
  }

  // 8. 检索 / 编辑 / 读取 / 命令
  if (SEARCH_TOKENS.has(token)) {
    return "search";
  }
  if (EDIT_TOKENS.has(token)) {
    return "edit";
  }
  if (READ_TOKENS.has(token) || mcp?.server === "scansci-pdf") {
    return "read";
  }
  if (COMMAND_TOKENS.has(token)) {
    if (cmd) {
      const bin = shellHeadBin(cmd);
      if (bin === "cat" && CAT_WRITE_RE.test(cmd)) return "edit";
      if (bin === "rg" || bin === "grep" || bin === "find") return "search";
    }
    return "command";
  }

  // 9. 插件与通用 MCP 工具
  if (PLUGIN_TOKENS.has(token) || mcp !== null || /插件|MCP|同花顺/.test(labelStr)) {
    return "plugin";
  }

  // 10. 兜底按中文语义标签识别
  if (labelStr) {
    if (/思考/.test(labelStr)) return "thinking";
    if (/网页|浏览器|联网/.test(labelStr)) return "web";
    if (/搜索|检索|查找/.test(labelStr)) return "search";
    if (/编辑|写入|修改/.test(labelStr)) return "edit";
    if (/读取|查看|解析|论文/.test(labelStr)) return "read";
    if (/终端|命令|脚本|执行代码/.test(labelStr)) return "command";
  }

  return "tool";
}
