#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import { closeSync, openSync, readSync, renameSync, rmSync, writeSync } from "node:fs";
import { resolve } from "node:path";

const PE_HEADER_READ = 4096;
const OPTIONAL_SUBSYSTEM_OFFSET = 68;

function u16(bytes: Uint8Array, offset: number): number {
	return (bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8);
}

function u32(bytes: Uint8Array, offset: number): number {
	return (
		((bytes[offset] ?? 0) |
			((bytes[offset + 1] ?? 0) << 8) |
			((bytes[offset + 2] ?? 0) << 16) |
			((bytes[offset + 3] ?? 0) << 24)) >>>
		0
	);
}

export function peSubsystemOffset(header: Uint8Array): number {
	if (header.byteLength < 0x40 || header[0] !== 0x4d || header[1] !== 0x5a) {
		throw new Error("not a PE file: missing MZ header");
	}
	const peOffset = u32(header, 0x3c);
	if (
		peOffset + 24 > header.byteLength ||
		header[peOffset] !== 0x50 ||
		header[peOffset + 1] !== 0x45 ||
		header[peOffset + 2] !== 0 ||
		header[peOffset + 3] !== 0
	) {
		throw new Error("not a PE file: missing PE signature");
	}
	const optionalOffset = peOffset + 24;
	const subsystemOffset = optionalOffset + OPTIONAL_SUBSYSTEM_OFFSET;
	if (subsystemOffset + 2 > header.byteLength) {
		throw new Error("PE optional header is truncated");
	}
	const magic = u16(header, optionalOffset);
	if (magic !== 0x10b && magic !== 0x20b) {
		throw new Error(`unexpected PE optional header magic ${magic}`);
	}
	return subsystemOffset;
}

export function patchPeSubsystem(header: Uint8Array, subsystem = 2): number {
	const offset = peSubsystemOffset(header);
	header[offset] = subsystem & 0xff;
	header[offset + 1] = (subsystem >> 8) & 0xff;
	return offset;
}

export function setGuiSubsystem(file: string): void {
	const fd = openSync(file, "r+");
	try {
		const header = Buffer.alloc(PE_HEADER_READ);
		const read = readSync(fd, header, 0, header.length, 0);
		const offset = peSubsystemOffset(header.subarray(0, read));
		const value = Buffer.alloc(2);
		value.writeUInt16LE(2, 0);
		writeSync(fd, value, 0, 2, offset);
	} finally {
		closeSync(fd);
	}
}

function outputPath(argv: string[]): string {
	let out = "goblin-hand.exe";
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--out") {
			const next = argv[i + 1];
			if (next === undefined) throw new Error("--out needs a path");
			out = next;
			i++;
			continue;
		}
		if (arg?.startsWith("--out=") === true) {
			out = arg.slice("--out=".length);
			continue;
		}
		throw new Error(`unknown argument: ${arg ?? ""}`);
	}
	return resolve(process.cwd(), out);
}

if (import.meta.main) {
	const out = outputPath(process.argv.slice(2));
	const temp = `${out}.${process.pid}.tmp.exe`;
	let built = false;
	try {
		const result = spawnSync(
			process.execPath,
			["build", "--compile", "--target=bun-windows-x64", "hand/main.ts", "--outfile", temp],
			{ cwd: process.cwd(), stdio: "inherit", timeout: 240_000, killSignal: "SIGKILL" },
		);
		if (result.error !== undefined) throw result.error;
		if (result.status !== 0) {
			process.exitCode = result.status ?? 1;
		} else {
			setGuiSubsystem(temp);
			renameSync(temp, out);
			built = true;
			process.stdout.write(`built hand exe at ${out}\n`);
		}
	} catch (err) {
		process.stderr.write(`build-hand: ${err instanceof Error ? err.message : String(err)}\n`);
		process.exitCode = 1;
	} finally {
		if (!built) {
			try {
				rmSync(temp, { force: true });
			} catch (err) {
				void err;
			}
		}
	}
}
