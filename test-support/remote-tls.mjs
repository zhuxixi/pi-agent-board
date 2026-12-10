import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function remoteTlsCertificates(t, names = ["old", "new", "other"]) {
	const directory = mkdtempSync(join(tmpdir(), "remote-transport-certs-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const openssl = (...args) => execFileSync("openssl", args, { stdio: ["ignore", "ignore", "pipe"] });
	openssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=Remote API Test CA", "-keyout", join(directory, "ca.key"), "-out", join(directory, "ca.pem"));
	openssl("req", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=localhost", "-keyout", join(directory, "server.key"), "-out", join(directory, "server.csr"));
	writeFileSync(join(directory, "server.ext"), "subjectAltName=DNS:localhost,IP:127.0.0.1\nextendedKeyUsage=serverAuth\n");
	openssl("x509", "-req", "-in", join(directory, "server.csr"), "-CA", join(directory, "ca.pem"), "-CAkey", join(directory, "ca.key"), "-CAcreateserial", "-days", "1", "-extfile", join(directory, "server.ext"), "-out", join(directory, "server.pem"));
	const clients = {};
	for (const name of names) {
		openssl("req", "-newkey", "rsa:2048", "-nodes", "-subj", `/CN=${name}`, "-keyout", join(directory, `${name}.key`), "-out", join(directory, `${name}.csr`));
		writeFileSync(join(directory, `${name}.ext`), "extendedKeyUsage=clientAuth\n");
		openssl("x509", "-req", "-in", join(directory, `${name}.csr`), "-CA", join(directory, "ca.pem"), "-CAkey", join(directory, "ca.key"), "-CAcreateserial", "-days", "1", "-extfile", join(directory, `${name}.ext`), "-out", join(directory, `${name}.pem`));
		const pem = readFileSync(join(directory, `${name}.pem`));
		clients[name] = {
			cert: pem,
			key: readFileSync(join(directory, `${name}.key`)),
			fingerprint: createHash("sha256").update(pemToDer(pem)).digest("hex"),
		};
	}
	return {
		clients,
		tls: {
			ca: readFileSync(join(directory, "ca.pem")),
			cert: readFileSync(join(directory, "server.pem")),
			key: readFileSync(join(directory, "server.key")),
		},
	};
}

function pemToDer(pem) {
	return Buffer.from(pem.toString().replace(/-----[^-]+-----|\s/g, ""), "base64");
}
