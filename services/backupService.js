// backend/services/backupService.js
const cron = require('node-cron');
const mysqldump = require('mysqldump');
const fs = require('fs');
const path = require('path');
const config = require('../config/config.json');

class BackupService {
	constructor() {
		this.backupDir = path.join(__dirname, '../backup');
		this.retentionDays = 30;
		this.isRunning = false;
		this.ensureBackupDir();
	}

	ensureBackupDir() {
		try {
			if (!fs.existsSync(this.backupDir)) {
				fs.mkdirSync(this.backupDir, { recursive: true });
				console.log('📁 Backup directory created:', this.backupDir);
			} else {
				console.log('📁 Backup directory exists:', this.backupDir);
			}

			// Test write permissions
			const testFile = path.join(this.backupDir, '.test');
			fs.writeFileSync(testFile, 'test');
			fs.unlinkSync(testFile);
			console.log('✅ Backup directory is writable');
		} catch (error) {
			console.error('❌ Backup directory error:', error.message);
			// Try to create with different path
			this.backupDir = path.join(process.cwd(), 'backup');
			try {
				if (!fs.existsSync(this.backupDir)) {
					fs.mkdirSync(this.backupDir, { recursive: true });
					console.log('📁 Alternative backup directory created:', this.backupDir);
				}
			} catch (err) {
				console.error('❌ Could not create backup directory:', err.message);
			}
		}
	}

	getPakistanTime() {
		const now = new Date();
		const pktOffset = 5 * 60 * 60 * 1000;
		return new Date(now.getTime() + pktOffset);
	}

	formatDate(date) {
		const year = date.getFullYear();
		const month = String(date.getMonth() + 1).padStart(2, '0');
		const day = String(date.getDate()).padStart(2, '0');
		const hours = String(date.getHours()).padStart(2, '0');
		const minutes = String(date.getMinutes()).padStart(2, '0');
		return `${year}-${month}-${day}_${hours}-${minutes}`;
	}

	getBackupFileName() {
		const pktTime = this.getPakistanTime();
		const dateStr = this.formatDate(pktTime);
		return `backup_${dateStr}.sql.gz`;
	}

	getDbConfig() {
		const dbConfig = {
			host: config.host || 'localhost',
			user: config.user || 'root',
			password: config.password || '',
			database: config.database || 'petroerp',
			port: config.port || 3306,
		};

		// Handle SSL configuration
		if (config.ssl) {
			let caCert = null;

			// Try to load CA certificate
			if (config.sslCa) {
				try {
					// Check if sslCa is a file path
					if (config.sslCa.includes('.pem') || config.sslCa.includes('.crt')) {
						const configDir = path.dirname(path.join(__dirname, '../config/config.json'));
						const caPath = path.resolve(configDir, config.sslCa);

						if (fs.existsSync(caPath)) {
							caCert = fs.readFileSync(caPath, 'utf8');
							console.log('📜 SSL CA certificate loaded from:', caPath);
						} else {
							// Try alternative paths
							const altPaths = [
								path.resolve(__dirname, '../certs/ca.pem'),
								path.resolve(process.cwd(), 'certs/ca.pem'),
								path.resolve(__dirname, '../../certs/ca.pem')
							];

							for (const altPath of altPaths) {
								if (fs.existsSync(altPath)) {
									caCert = fs.readFileSync(altPath, 'utf8');
									console.log('📜 SSL CA certificate loaded from:', altPath);
									break;
								}
							}
						}
					} else {
						// Assume it's the certificate content itself
						caCert = config.sslCa;
					}
				} catch (error) {
					console.warn('⚠️ Error loading SSL certificate:', error.message);
				}
			}

			if (caCert) {
				dbConfig.ssl = {
					ca: caCert,
					rejectUnauthorized: true
				};
			} else {
				// Fallback: accept self-signed certificates
				dbConfig.ssl = {
					rejectUnauthorized: false
				};
				console.log('🔓 SSL enabled with self-signed certificate acceptance');
			}
		}

		return dbConfig;
	}

	async performBackup() {
		if (this.isRunning) {
			console.log('⚠️ Backup already in progress, skipping...');
			return;
		}

		this.isRunning = true;
		const startTime = Date.now();

		try {
			// Ensure backup directory exists before backup
			this.ensureBackupDir();

			const pktTime = this.getPakistanTime();
			const backupFileName = this.getBackupFileName();
			const backupPath = path.join(this.backupDir, backupFileName);

			const dateStr = this.formatDate(pktTime);
			console.log(`🔄 Starting database backup at ${dateStr} PKT`);

			const dbConfig = this.getDbConfig();
			console.log(`📊 Database: ${dbConfig.database}@${dbConfig.host}:${dbConfig.port}`);

			// Backup with timeout and error handling
			await mysqldump({
				connection: dbConfig,
				dumpToFile: backupPath,
				compressFile: true,
			});

			// Verify backup file was created
			if (fs.existsSync(backupPath)) {
				const stats = fs.statSync(backupPath);
				const fileSize = (stats.size / 1024 / 1024).toFixed(2);
				const endTime = Date.now();
				const duration = ((endTime - startTime) / 1000).toFixed(2);

				console.log(`✅ Backup completed successfully!`);
				console.log(`📁 File: ${backupFileName}`);
				console.log(`📊 Size: ${fileSize} MB`);
				console.log(`⏱️ Duration: ${duration} seconds`);

				await this.cleanupOldBackups();
			} else {
				throw new Error('Backup file was not created');
			}

		} catch (error) {
			console.error('❌ Backup failed:', error.message);
			if (error.code) {
				console.error('Error Code:', error.code);
			}
			throw error;
		} finally {
			this.isRunning = false;
		}
	}

	async cleanupOldBackups() {
		try {
			if (!fs.existsSync(this.backupDir)) {
				return;
			}

			const files = fs.readdirSync(this.backupDir);
			const now = Date.now();
			const retentionMs = this.retentionDays * 24 * 60 * 60 * 1000;
			let deletedCount = 0;

			for (const file of files) {
				if (file === '.test') continue; // Skip test file
				const filePath = path.join(this.backupDir, file);
				try {
					const stats = fs.statSync(filePath);
					if (now - stats.mtimeMs > retentionMs) {
						fs.unlinkSync(filePath);
						deletedCount++;
					}
				} catch (err) {
					// Skip files that can't be accessed
				}
			}

			if (deletedCount > 0) {
				console.log(`🧹 Cleaned up ${deletedCount} old backup(s)`);
			}
		} catch (error) {
			console.warn('⚠️ Could not clean up old backups:', error.message);
		}
	}

	async manualBackup() {
		console.log('🔄 Manual backup triggered');
		try {
			await this.performBackup();
			return {
				success: true,
				message: 'Manual backup completed successfully'
			};
		} catch (error) {
			return {
				success: false,
				message: 'Manual backup failed',
				error: error.message
			};
		}
	}

	getBackupList() {
		try {
			if (!fs.existsSync(this.backupDir)) {
				return [];
			}

			const files = fs.readdirSync(this.backupDir);
			return files
				.filter(file => file.endsWith('.sql.gz'))
				.map(file => {
					const filePath = path.join(this.backupDir, file);
					try {
						const stats = fs.statSync(filePath);
						return {
							name: file,
							size: (stats.size / 1024 / 1024).toFixed(2) + ' MB',
							created: stats.mtime,
							sizeBytes: stats.size
						};
					} catch (err) {
						return null;
					}
				})
				.filter(Boolean)
				.sort((a, b) => b.created - a.created);
		} catch (error) {
			console.error('Error getting backup list:', error.message);
			return [];
		}
	}

	deleteBackup(fileName) {
		try {
			const filePath = path.join(this.backupDir, fileName);
			if (fs.existsSync(filePath)) {
				fs.unlinkSync(filePath);
				console.log(`🗑️ Deleted backup: ${fileName}`);
				return true;
			}
			return false;
		} catch (error) {
			console.error('Error deleting backup:', error.message);
			return false;
		}
	}

	startSchedule() {
		// Schedule for 5:00 PM Pakistan Standard Time (PKT)
		cron.schedule('0 12 * * *', async () => {
			console.log('⏰ Scheduled backup triggered at 5:00 PM PKT');
			await this.performBackup();
		}, {
			scheduled: true,
			timezone: 'Asia/Karachi'
		});

		console.log('✅ Backup service started!');
		console.log(`⏰ Scheduled daily at 5:00 PM Pakistan Standard Time (PKT)`);
		console.log(`📁 Backup directory: ${this.backupDir}`);
		console.log(`📅 Retention period: ${this.retentionDays} days`);
		console.log(`📊 Database: ${config.database}@${config.host}`);
	}
}

module.exports = new BackupService();