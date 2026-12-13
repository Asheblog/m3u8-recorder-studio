/**
 * Navigation model — one array drives the desktop sidebar, the mobile tab bar
 * and the router. Adding a page means editing this file and the router only.
 */

import type { LucideIcon } from 'lucide-react';
import {
  CalendarClock,
  FolderDown,
  LayoutDashboard,
  Radio,
  Layers,
  ShieldCheck,
} from 'lucide-react';

export interface NavItem {
  /** Route path (`/` for the index route). */
  to: string;
  label: string;
  /** Short label for the mobile tab bar. */
  shortLabel: string;
  icon: LucideIcon;
  /** Only rendered for admins. */
  adminOnly?: boolean;
  /** Shown in the mobile bottom bar (max 4 fit comfortably). */
  mobile?: boolean;
  description: string;
}

export const NAV_ITEMS: readonly NavItem[] = [
  {
    to: '/',
    label: '工作台',
    shortLabel: '工作台',
    icon: LayoutDashboard,
    mobile: true,
    description: '录制任务与实时终端',
  },
  {
    to: '/batch',
    label: '批量任务组',
    shortLabel: '批量',
    icon: Layers,
    mobile: true,
    description: '任务组与批量录制',
  },
  {
    to: '/iptv',
    label: '直播 / IPTV',
    shortLabel: '直播',
    icon: Radio,
    mobile: true,
    description: '频道预览与一键录制',
  },
  {
    to: '/files',
    label: '文件库',
    shortLabel: '文件',
    icon: FolderDown,
    mobile: true,
    description: '成品文件与存储配额',
  },
  {
    to: '/schedules',
    label: '定时录制',
    shortLabel: '定时',
    icon: CalendarClock,
    description: '按时间表自动录制直播频道',
  },
  {
    to: '/admin',
    label: '系统管理',
    shortLabel: '管理',
    icon: ShieldCheck,
    adminOnly: true,
    description: '用户、配额与系统设置',
  },
];

/** Items visible to a given role. */
export function navItemsFor(isAdmin: boolean): NavItem[] {
  return NAV_ITEMS.filter((item) => item.adminOnly !== true || isAdmin);
}

export function mobileNavItemsFor(isAdmin: boolean): NavItem[] {
  return navItemsFor(isAdmin).filter((item) => item.mobile === true);
}
