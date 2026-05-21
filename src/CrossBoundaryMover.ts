import { App, TFolder, Notice, normalizePath } from 'obsidian';
import { VirtualAdapter } from './VirtualAdapter';
import { PathMapper } from './PathMapper';
import { logger } from './logger';

// Type definitions to help with dynamic internal vault APIs.
interface ObsidianVaultEvents {
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	onChange(event: string, path: string, oldPath: string | null, stat: any): Promise<void>;
}

export class CrossBoundaryMover {
	constructor(
		private app: App,
		private virtualAdapter: VirtualAdapter,
		private pathMapper: PathMapper,
	) {}

	private async readAnyPath(normalizedPath: string): Promise<{ text: string | null; binary: ArrayBuffer | null }> {
		logger.debug('[FolderBridge CrossBoundary] readAnyPath', { path: normalizedPath });
		try {
			// VirtualAdapter.read() handles both mount paths and plain vault paths
			const text = await this.virtualAdapter.read(normalizedPath);
			logger.debug('[FolderBridge CrossBoundary] readAnyPath → text', { path: normalizedPath, bytes: text.length });
			return { text, binary: null };
		} catch {
			try {
				const binary = await this.virtualAdapter.readBinary(normalizedPath);
				logger.debug('[FolderBridge CrossBoundary] readAnyPath → binary', { path: normalizedPath, bytes: binary.byteLength });
				return { text: null, binary };
			} catch (e) {
				logger.error('[FolderBridge CrossBoundary] readAnyPath failed', { path: normalizedPath, error: e instanceof Error ? e.message : String(e) });
				throw new Error(`Folder Bridge: Could not read "${normalizedPath}": ${(e as Error).message}`);
			}
		}
	}

	private async writeAnyPath(
		normalizedPath: string,
		text: string | null,
		binary: ArrayBuffer | null
	): Promise<void> {
		logger.debug('[FolderBridge CrossBoundary] writeAnyPath', {
			path: normalizedPath,
			mode: text !== null ? 'text' : 'binary',
			bytes: text !== null ? text.length : binary?.byteLength,
		});

		// Ensure parent directory exists on both local vault and mount backends
		const parentDir = normalizePath(normalizedPath.split('/').slice(0, -1).join('/'));
		if (parentDir && parentDir !== '.') {
			try {
				await this.virtualAdapter.mkdir(parentDir);
			} catch {
				// Directory may already exist; ignore
			}
		}

		if (text !== null) {
			await this.virtualAdapter.write(normalizedPath, text);
		} else if (binary !== null) {
			await this.virtualAdapter.writeBinary(normalizedPath, binary);
		} else {
			throw new Error('Folder Bridge: writeAnyPath called with no content');
		}

		logger.debug('[FolderBridge CrossBoundary] writeAnyPath complete', { path: normalizedPath });
	}

	private async deleteAnyPath(normalizedPath: string): Promise<void> {
		logger.debug('[FolderBridge CrossBoundary] deleteAnyPath', { path: normalizedPath });
		const success = await this.virtualAdapter.trashSystem(normalizedPath);
		if (!success) {
			await this.virtualAdapter.trashLocal(normalizedPath);
		}
		logger.debug('[FolderBridge CrossBoundary] deleteAnyPath complete', { path: normalizedPath });
	}

	private async notifyCreated(normalizedPath: string): Promise<void> {
		const vault = this.app.vault as unknown as ObsidianVaultEvents;
		if (typeof vault.onChange !== 'function') return;
		try {
			const stat = await this.virtualAdapter.stat(normalizedPath);
			await vault.onChange('file-created', normalizedPath, null, stat);
			logger.debug('[FolderBridge CrossBoundary] notifyCreated emitted', { path: normalizedPath });
		} catch (e) {
			logger.warn('[FolderBridge CrossBoundary] notifyCreated failed', { path: normalizedPath, error: e instanceof Error ? e.message : String(e) });
		}
	}

	private async notifyDeleted(normalizedPath: string): Promise<void> {
		const vault = this.app.vault as unknown as ObsidianVaultEvents;
		if (typeof vault.onChange !== 'function') return;
		try {
			const existing = this.app.vault.getAbstractFileByPath(normalizedPath);
			const eventType = existing instanceof TFolder ? 'folder-removed' : 'file-removed';
			await vault.onChange(eventType, normalizedPath, null, null);
			logger.debug('[FolderBridge CrossBoundary] notifyDeleted emitted', { path: normalizedPath, eventType });
		} catch (e) {
			logger.warn('[FolderBridge CrossBoundary] notifyDeleted failed', { path: normalizedPath, error: e instanceof Error ? e.message : String(e) });
		}
	}

	async moveCrossBoundary(
		srcNormalizedPath: string,
		dstNormalizedPath: string,
		label: string   // for user-facing notices and logs, e.g. "Move into mount"
	): Promise<void> {
		logger.debug(`[FolderBridge CrossBoundary] ${label} START`, {
			src: srcNormalizedPath,
			dst: dstNormalizedPath,
		});

		const srcMount = this.pathMapper.findMount(srcNormalizedPath);
		const dstMount = this.pathMapper.findMount(dstNormalizedPath);

		logger.debug(`[FolderBridge CrossBoundary] ${label} mounts`, {
			srcMount: srcMount?.id ?? 'vault',
			dstMount: dstMount?.id ?? 'vault',
		});

		// Check read-only on destination mount
		if (dstMount?.readOnly) {
			new Notice(`Folder Bridge: "${dstMount.virtualPath}" is read-only — move cancelled.`);
			logger.warn(`[FolderBridge CrossBoundary] ${label} aborted — destination read-only`, { mountId: dstMount.id });
			return;
		}

		// Check read-only on source mount (deletion step)
		if (srcMount?.readOnly) {
			new Notice(`Folder Bridge: "${srcMount.virtualPath}" is read-only — cannot remove source after copy.`);
			logger.warn(`[FolderBridge CrossBoundary] ${label} aborted — source read-only`, { mountId: srcMount.id });
			return;
		}

		if (srcMount && srcMount.allowCrossBoundaryMove === false) {
			new Notice(`Folder Bridge: Cross-boundary moves are disabled for "${srcMount.virtualPath}".`);
			logger.warn('[FolderBridge CrossBoundary] blocked — allowCrossBoundaryMove=false on source', { mountId: srcMount.id });
			return;
		}

		if (dstMount && dstMount.allowCrossBoundaryMove === false) {
			new Notice(`Folder Bridge: Cross-boundary moves are disabled for "${dstMount.virtualPath}".`);
			logger.warn('[FolderBridge CrossBoundary] blocked — allowCrossBoundaryMove=false on destination', { mountId: dstMount.id });
			return;
		}

		// Step 1: Read source
		const { text, binary } = await this.readAnyPath(srcNormalizedPath);

		// Step 2: Write to destination
		try {
			await this.writeAnyPath(dstNormalizedPath, text, binary);
		} catch (writeErr) {
			logger.error('[FolderBridge CrossBoundary] write failed, no source deleted', {
				src: srcNormalizedPath, dst: dstNormalizedPath, error: writeErr instanceof Error ? writeErr.message : String(writeErr),
			});
			new Notice(`Folder Bridge: Move failed — could not write to destination. Source unchanged.`);
			throw writeErr;
		}

		// Step 3: Notify Obsidian that the destination file now exists
		await this.notifyCreated(dstNormalizedPath);

		// Step 4: Delete source — if this fails, warn but do NOT throw (content is safely at destination)
		try {
			await this.deleteAnyPath(srcNormalizedPath);
			// Step 5: Notify Obsidian that the source file is gone
			await this.notifyDeleted(srcNormalizedPath);
		} catch (deleteErr) {
			logger.error('[FolderBridge CrossBoundary] delete source failed after successful write', {
				src: srcNormalizedPath, dst: dstNormalizedPath, error: deleteErr instanceof Error ? deleteErr.message : String(deleteErr),
			});
			new Notice(
				`Folder Bridge: File was copied to destination but could not be removed from source. ` +
				`Please remove "${srcNormalizedPath}" manually.`,
				10000
			);
			// Do not rethrow — the data is safe at the destination
		}

		logger.debug(`[FolderBridge CrossBoundary] ${label} COMPLETE`, {
			src: srcNormalizedPath,
			dst: dstNormalizedPath,
		});

		new Notice(`Folder Bridge: Moved "${srcNormalizedPath.split('/').pop()}" ✓`);
	}

	async moveFolderCrossBoundary(
		srcFolderPath: string,
		dstFolderPath: string,
		label: string
	): Promise<void> {
		logger.debug(`[FolderBridge CrossBoundary] ${label} FOLDER START`, {
			src: srcFolderPath,
			dst: dstFolderPath,
		});

		const listing = await this.virtualAdapter.list(srcFolderPath);

		// Create destination folder first
		await this.virtualAdapter.mkdir(dstFolderPath);

		// Recurse into subfolders
		for (const subFolder of listing.folders) {
			const srcSub = normalizePath(`${srcFolderPath}/${subFolder.split('/').pop()}`);
			const dstSub = normalizePath(`${dstFolderPath}/${subFolder.split('/').pop()}`);
			await this.moveFolderCrossBoundary(srcSub, dstSub, label);
		}

		// Move each file
		for (const filePath of listing.files) {
			const filename = filePath.split('/').pop()!;
			const srcFile = normalizePath(`${srcFolderPath}/${filename}`);
			const dstFile = normalizePath(`${dstFolderPath}/${filename}`);
			await this.moveCrossBoundary(srcFile, dstFile, label);
		}

		// Remove now-empty source folder
		try {
			await this.virtualAdapter.rmdir(srcFolderPath, false);
			await this.notifyDeleted(srcFolderPath);
			logger.debug(`[FolderBridge CrossBoundary] ${label} removed source folder`, { path: srcFolderPath });
		} catch (e) {
			logger.warn(`[FolderBridge CrossBoundary] ${label} could not remove source folder`, { path: srcFolderPath, error: e instanceof Error ? e.message : String(e) });
		}
	}
}
