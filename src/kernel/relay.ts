/**
 * 梨园统一中转防拦截与采样参数传输包装。
 *
 * 将原本分散在 agent / roleplay 两处的
 * turnShieldSeed + attemptRelayOverlay + wrapRelayStreamFn + applyRelayHeaders + applyProjectedSamplers + applyRelayPayload
 * 收口为单一入口，保证双模式拥有完全一致的中转防拦截、输入混淆、载体工具切换与采样参数注入行为。
 */

import { applyProjectedSamplers, resolveSamplerProfile } from "../samplers.ts";
import type { RelayPolicyConfig, RpConfig } from "../types.ts";
import type { StageModelLike, StageStreamFn } from "../stage/engine.ts";
import { applyRelayHeaders, applyRelayPayload, type RelayModelLike } from "../stage/provider-relay.ts";
import { wrapRelayStreamFn, type AttemptRelayOverlay } from "../stage/provider-relay-stream.ts";

export interface KernelRelayTransportOptions {
	rawStreamFn: StageStreamFn;
	model: StageModelLike;
	policy?: RelayPolicyConfig;
	hasActivePreset?: boolean;
	isAgentTurn?: boolean;
	/** 脱壳动笔通道专用极简交稿工具（供 toolOutputMode=on 或 auto 遇输出侧审查降级） */
	deliveryToolDef?: { name: string; description: string; parameters: Record<string, unknown> };
	/** 可选同轮共享防路由种子（主 Agent 与同轮脱壳动笔子调用共用，保前缀缓存） */
	turnShieldSeed?: number;
	samplers?: RpConfig["samplers"];
	currentTurnUserText: string;
	onRecoveryActivity?: (detail: string) => void;
}

export interface KernelRelayTransport {
	streamFn: StageStreamFn;
	onProviderHeaders: (headers: Record<string, string>) => void;
	onProviderPayload: (payload: unknown) => unknown;
	getAttemptOverlay: () => AttemptRelayOverlay;
	turnShieldSeed: number;
}

export function createKernelRelayTransport(opts: KernelRelayTransportOptions): KernelRelayTransport {
	const turnShieldSeed =
		typeof opts.turnShieldSeed === "number" && Number.isFinite(opts.turnShieldSeed)
			? (opts.turnShieldSeed >>> 0) || 1
			: (Math.floor(Math.random() * 0x7fffffff) + 1) >>> 0;
	let attemptOverlay: AttemptRelayOverlay = { shieldSeed: turnShieldSeed };

	const streamFn = wrapRelayStreamFn(opts.rawStreamFn, {
		policy: opts.policy,
		hasActivePreset: opts.isAgentTurn ? false : opts.hasActivePreset === true,
		isAgentTurn: opts.isAgentTurn === true,
		...(opts.deliveryToolDef ? { deliveryToolDef: opts.deliveryToolDef } : {}),
		turnShieldSeed,
		setAttemptOverlay: (overlay) => {
			attemptOverlay = overlay;
		},
		onRecoveryActivity: opts.onRecoveryActivity,
	});

	const onProviderHeaders = (requestHeaders: Record<string, string>): void => {
		applyRelayHeaders(requestHeaders, opts.policy);
	};

	const onProviderPayload = (payload: unknown): unknown => {
		if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
		let next = payload as Record<string, unknown>;
		let mutated = false;
		const samplerTarget = {
			provider: opts.model.provider,
			modelId: opts.model.id,
			baseUrl: opts.model.baseUrl,
			api: typeof opts.model.api === "string" ? opts.model.api : undefined,
			...(opts.policy?.customExcludeBody?.length ? { excludeKeys: opts.policy.customExcludeBody } : {}),
		};
		const hasExplicitSamplers = Boolean(opts.samplers && Object.keys(opts.samplers).length > 0);
		if (hasExplicitSamplers || resolveSamplerProfile(samplerTarget) === "none") {
			next = applyProjectedSamplers(next, opts.samplers ?? {}, samplerTarget);
			mutated = true;
		}
		const relayed = applyRelayPayload(next, opts.model as RelayModelLike, {
			policy: opts.policy,
			forcedToolChoice: attemptOverlay.forcedToolChoice,
			overrideShieldMode: attemptOverlay.overrideShieldMode,
			overrideContextPackMode: attemptOverlay.overrideContextPackMode,
			reinforceDelivery: attemptOverlay.reinforceDelivery,
			disableOpenAiSafetyField: attemptOverlay.disableOpenAiSafetyField,
			currentTurnUserText: opts.currentTurnUserText,
			shieldSeed: attemptOverlay.shieldSeed,
		});
		if (relayed !== undefined) {
			next = relayed;
			mutated = true;
		}
		return mutated ? next : undefined;
	};

	return {
		streamFn,
		onProviderHeaders,
		onProviderPayload,
		getAttemptOverlay: () => attemptOverlay,
		turnShieldSeed,
	};
}
