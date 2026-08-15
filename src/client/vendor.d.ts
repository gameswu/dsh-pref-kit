/**
 * src/client/vendor.d.ts — 客户端平台模块的最小环境声明：这些模块由
 * loader 的 require() 在运行时解析（bundle 中保持 external），本包不安装
 * 其类型，仅声明本插件用到的面。
 *
 * 注意：本文件必须是脚本文件（无顶层 import/export），否则 ambient
 * module 声明不生效。
 */

declare module '@deepseek-ai/dsh-client-ui-primitives' {
  import type { ReactNode } from 'react'
  export function IconChevronDownOutline14(props: { size?: number; className?: string }): ReactNode
}
