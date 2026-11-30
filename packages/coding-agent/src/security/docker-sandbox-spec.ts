/**
 * Hardened Docker "Own Computer" Sandbox + Public-Only Egress Firewall Spec.
 *
 * Inspired by n8n Nod's `compose.yaml`:
 * - Generates a locked-down Docker Compose spec with `cap_drop: [ALL]`,
 *   `no-new-privileges:true`, `read_only: true` browser container, and a
 *   dedicated `workspace-network` sidecar (`NET_ADMIN`) running `iptables`
 *   rules that block loopback, RFC1918 LAN, link-local/cloud metadata, and
 *   CGNAT egress while allowing public internet traffic.
 */

export interface DockerSandboxSpecOptions {
	workspaceDir: string;
	browserCpus?: number;
	workspaceCpus?: number;
	memoryLimit?: string;
}

export function generateEgressFirewallScript(): string {
	return [
		"#!/bin/sh",
		"set -eu",
		"iptables -P OUTPUT ACCEPT",
		"# Allow loopback inside the netns only",
		"iptables -A OUTPUT -o lo -j ACCEPT",
		"# Allow established connections",
		"iptables -A OUTPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT",
		"# Block private / LAN / metadata ranges (SSRF & lateral movement protection)",
		"for cidr in 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 172.16.0.0/12 192.168.0.0/16 224.0.0.0/4 240.0.0.0/4; do",
		"  iptables -A OUTPUT -d \"$cidr\" -j REJECT --reject-with icmp-net-prohibited",
		"done",
		"touch /tmp/network-ready",
		"exec sleep infinity",
	].join("\n");
}

export function generateDockerSandboxCompose(options: DockerSandboxSpecOptions): string {
	const browserCpus = options.browserCpus ?? 4;
	const workspaceCpus = options.workspaceCpus ?? 4;
	const mem = options.memoryLimit ?? "4g";
	return [
		"name: aery-sandbox",
		"services:",
		"  workspace-network:",
		"    image: alpine:3.21",
		"    dns: [1.1.1.1, 8.8.8.8]",
		"    init: true",
		"    cap_drop: [ALL]",
		"    cap_add: [NET_ADMIN]",
		"    security_opt: [no-new-privileges:true]",
		"    read_only: true",
		"    tmpfs:",
		"      - /tmp:size=1m",
		"    pids_limit: 32",
		"    mem_limit: 64m",
		"    entrypoint: [/usr/local/bin/aery-egress-firewall]",
		"    healthcheck:",
		"      test: ['CMD', 'test', '-f', '/tmp/network-ready']",
		"      interval: 2s",
		"      timeout: 3s",
		"      retries: 10",
		"  workspace:",
		"    image: node:24-bookworm-slim",
		"    init: true",
		"    cap_drop: [ALL]",
		"    security_opt: [no-new-privileges:true]",
		"    pids_limit: 2048",
		`    mem_limit: ${mem}`,
		`    cpus: ${workspaceCpus}`,
		"    network_mode: service:workspace-network",
		"    depends_on:",
		"      workspace-network:",
		"        condition: service_healthy",
		"    volumes:",
		`      - ${options.workspaceDir}:/workspace`,
		"    command: ['sleep', 'infinity']",
		"  browser:",
		"    image: chromedp/headless-shell:latest",
		"    init: true",
		"    cap_drop: [ALL]",
		"    security_opt: [no-new-privileges:true]",
		"    read_only: true",
		"    pids_limit: 2048",
		`    mem_limit: ${mem}`,
		`    cpus: ${browserCpus}`,
		"    shm_size: 1g",
		"    network_mode: service:workspace-network",
		"    depends_on:",
		"      workspace-network:",
		"        condition: service_healthy",
		"    tmpfs:",
		"      - /tmp:size=512m",
	].join("\n");
}
