/**
 * dsh-pref-kit · Typert host-face 工件（exports["./typert"]）。
 *
 * typert-loader 在条目挂载时自动发现本模块的 TYPERT 清单并注册进
 * ctx.typert（官方约定：包导出 "./typert"，模块导出 TYPERT）。
 * 清单描述 prefKit Remote 的两个严格端点（prefKit/get、prefKit/set），
 * 网关据此做边界校验与调度；本工件由 tsc 编译到 dist/host/typert.js。
 *
 * 注意：清单 codec 必须是 zod v4 实例（typert-loader 以 `_zod` 品牌校验），
 * 而组合行 Config 的校验用的是 Schemastery（见 plugin.ts 的 Config 导出），
 * 两者是不同机制、各司其职。
 */
import { z } from 'zod';
const windowMsSchema = z.number();
const configSchema = z.object({ windowMs: z.number() });
export const TYPERT = {
    package: 'dsh-pref-kit',
    face: 'host',
    schemas: [],
    invocations: [
        {
            id: 'dsh-pref-kit#prefKit/get',
            service: 'prefKit',
            namespace: 'prefKit',
            method: 'get',
            invocation: { kind: 'direct' },
            parameters: [],
            result: {
                mode: 'strict',
                typeSymbol: 'dsh-pref-kit/types#Config',
                schema: configSchema,
            },
        },
        {
            id: 'dsh-pref-kit#prefKit/set',
            service: 'prefKit',
            namespace: 'prefKit',
            method: 'set',
            invocation: { kind: 'direct' },
            parameters: [
                {
                    name: 'windowMs',
                    wire: 'windowMs',
                    source: 'json',
                    codec: { mode: 'strict', typeSymbol: 'number', schema: windowMsSchema },
                },
            ],
            result: {
                mode: 'strict',
                typeSymbol: 'dsh-pref-kit/types#Config',
                schema: configSchema,
            },
        },
    ],
    model: {
        services: [],
        events: [],
        objects: [],
    },
};
