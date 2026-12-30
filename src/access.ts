/**
 * 访问密码（Web 登录）：scrypt 加盐哈希 + 持久化会话 token（纯函数，零 pi 依赖）。
 *
 * - 存储 `.liyuan/access.json`（.gitignore 已覆盖 .liyuan/*，不随仓库分发）；
 * - 未设置密码 = 完全开放（首次使用零门槛）；设置后 REST / WS / 媒体托管统一凭 Cookie 过闸；
 * - 设置/修改密码会清空全部旧 token（所有已登录设备下线），并为当前设备签发新 token。
 */

import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

export const ACCESS_COOKIE = "liyuan_access";
const MAX_TOKENS = 20;

interface AccessToken {
	id: string;
	createdAt: number;
}

export interface AccessData {
	salt: string;
	hash: string;
	tokens: AccessToken[];
}

function accessPath(cwd: string): string {
	return join(cwd, ".liyuan", "access.json");
}

export function loadAccess(cwd: string): AccessData | null {
	const p = accessPath(cwd);
	if (!existsSync(p)) return null;
	const raw = JSON.parse(readFileSync(p, "utf8")) as Partial<AccessData>;
	if (typeof raw.salt !== "string" || !raw.salt || typeof raw.hash !== "string" || !raw.hash) {
		throw new Error(`访问密码配置文件损坏（${p}），出于安全考虑拒绝以无密码模式启动；请修复或手动删除该文件后重试。`);
	}
	const tokens = Array.isArray(raw.tokens)
		? raw.tokens.filter((t): t is AccessToken => !!t && typeof t.id === "string")
		: [];
	return { salt: raw.salt, hash: raw.hash, tokens };
}

/**
 * 解析访问密码配置真实落盘路径：
 * Docker 模式下 `/app/.liyuan/access.json` 是指向宿主机持久化卷 `/app/config/.liyuan/access.json` 的软链；
 * 若直接对软链路径执行 renameSync/rmSync，会打断软链导致密码写入临时容器层或删密码重启后复活。
 * 这里穿透软链直接原子操作真身，保护软链完好无损。
 */
function resolveAccessTarget(cwd: string): { target: string; isSymlink: boolean } {
	const link = accessPath(cwd);
	try {
		if (lstatSync(link).isSymbolicLink()) {
			const raw = readlinkSync(link);
			const target = isAbsolute(raw) ? raw : resolve(dirname(link), raw);
			return { target, isSymlink: true };
		}
	} catch {
		/* 尚未创建 */
	}
	return { target: link, isSymlink: false };
}

function save(cwd: string, data: AccessData): void {
	const { target } = resolveAccessTarget(cwd);
	mkdirSync(dirname(target), { recursive: true });
	const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(data, null, "\t")}\n`, { encoding: "utf8", mode: 0o600 });
	renameSync(tmp, target);
}

function hashPassword(password: string, salt: string): string {
	return scryptSync(password, salt, 64).toString("hex");
}

/** 设置/修改密码：清空旧 token（所有设备下线），返回为当前设备签发的新 token */
export function setPassword(cwd: string, password: string): { data: AccessData; token: string } {
	const salt = randomBytes(16).toString("hex");
	const token = randomBytes(32).toString("hex");
	const data: AccessData = { salt, hash: hashPassword(password, salt), tokens: [{ id: token, createdAt: Date.now() }] };
	save(cwd, data);
	return { data, token };
}

/** 关闭密码：删除真实存储文件（Docker 软链场景保留软链仅删真身，避免重启复活旧密码） */
export function clearPassword(cwd: string): void {
	const { target } = resolveAccessTarget(cwd);
	try {
		rmSync(target);
	} catch {
		/* 文件不存在即目标态 */
	}
}

export function verifyPassword(data: AccessData, password: string): boolean {
	const a = Buffer.from(hashPassword(password, data.salt), "hex");
	const b = Buffer.from(data.hash, "hex");
	return a.length === b.length && timingSafeEqual(a, b);
}

/** 登录成功后签发新 token 并落盘（FIFO，上限 MAX_TOKENS） */
export function issueToken(cwd: string, data: AccessData): string {
	const token = randomBytes(32).toString("hex");
	data.tokens.push({ id: token, createdAt: Date.now() });
	while (data.tokens.length > MAX_TOKENS) data.tokens.shift();
	save(cwd, data);
	return token;
}

export function verifyToken(data: AccessData, token: string | undefined): boolean {
	if (!token) return false;
	const t = Buffer.from(token);
	let ok = false;
	for (const item of data.tokens) {
		const id = Buffer.from(item.id);
		if (id.length === t.length && timingSafeEqual(id, t)) ok = true;
	}
	return ok;
}

/** 注销：吊销单个 token */
export function revokeToken(cwd: string, data: AccessData, token: string | undefined): void {
	if (!token) return;
	const before = data.tokens.length;
	data.tokens = data.tokens.filter((t) => t.id !== token);
	if (data.tokens.length !== before) save(cwd, data);
}

/** 解析 Cookie 请求头 */
export function parseCookies(header: string | undefined): Record<string, string> {
	const out: Record<string, string> = {};
	if (!header) return out;
	for (const part of header.split(";")) {
		const i = part.indexOf("=");
		if (i > 0) {
			try {
				out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
			} catch {
				/* 非法编码的杂项 cookie 忽略 */
			}
		}
	}
	return out;
}
