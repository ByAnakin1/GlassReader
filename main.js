const { app, BrowserWindow, ipcMain, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const AdmZip = require('adm-zip');
const { createExtractorFromData } = require('node-unrar-js');
const Store = require('electron-store');

const store = new Store();
let mainWindow;

// Cache directories
const COVERS_DIR = path.join(app.getPath('userData'), 'covers');
if (!fs.existsSync(COVERS_DIR)) fs.mkdirSync(COVERS_DIR);

// --- SESIÓN DE LECTURA ---
let currentBookSession = {
    filePath: null,
    type: null,
    entries: [],
    zipInstance: null,
    rarBuffer: null
};

// Utils
const getFileId = (p) => crypto.createHash('md5').update(p).digest('hex');
const isImage = (f) => f.match(/\.(jpg|jpeg|png|webp|bmp|gif)$/i);
// Ordenación natural mejorada (detecta números dentro de strings)
const naturalSort = (a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });

function createWindow() {
    mainWindow = new BrowserWindow({
        width: 1280, height: 850, minWidth: 1000, minHeight: 700,
        title: 'GlassReader', frame: false, transparent: true, backgroundColor: '#00000000',
        webPreferences: { nodeIntegration: true, contextIsolation: false, webSecurity: false }
    });
    mainWindow.loadFile('index.html');
}

app.whenReady().then(createWindow);
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });

// --- IPC HANDLERS ---

ipcMain.on('window-control', (e, a) => {
    if (!mainWindow) return;
    if (a === 'min') mainWindow.minimize();
    if (a === 'max') mainWindow.isMaximized() ? mainWindow.unmaximize() : mainWindow.maximize();
    if (a === 'close') app.quit();
});

ipcMain.handle('get-settings', () => ({ paths: store.get('libraryPaths') || [] }));

// --- CARGA DE BIBLIOTECA ---
ipcMain.handle('load-library', async () => {
    const paths = store.get('libraryPaths') || [];
    let libraryData = [];

    for (const folderPath of paths) {
        if (!fs.existsSync(folderPath)) continue;
        let files;
        try { files = fs.readdirSync(folderPath).filter(f => f.match(/\.(cbz|cbr|pdf)$/i)); } catch { continue; }

        for (const file of files) {
            try {
                const fullPath = path.join(folderPath, file);
                const stats = fs.statSync(fullPath);
                const fileId = getFileId(fullPath);
                const progress = store.get(`progress.${fileId}`) || { current: 0, total: 0, lastRead: 0 };
                
                // Portada
                const cachedCover = path.join(COVERS_DIR, `${fileId}.jpg`);
                let coverSrc = null;

                if (fs.existsSync(cachedCover)) {
                    coverSrc = `file://${cachedCover}`;
                } else {
                    // Intento ligero de obtener portada CBZ sin bloquear
                    if (file.toLowerCase().endsWith('.cbz')) {
                        try {
                            const zip = new AdmZip(fullPath);
                            const entries = zip.getEntries().filter(e => !e.isDirectory && isImage(e.entryName));
                            if (entries.length) {
                                entries.sort((a,b)=> naturalSort(a.entryName, b.entryName));
                                fs.writeFileSync(cachedCover, entries[0].getData());
                                coverSrc = `file://${cachedCover}`;
                            }
                        } catch(e){}
                    }
                }

                libraryData.push({
                    id: fileId,
                    name: file,
                    path: fullPath,
                    folder: path.dirname(fullPath),
                    sizeBytes: stats.size,
                    size: (stats.size / (1024 * 1024)).toFixed(1) + ' MB',
                    type: path.extname(file).substring(1).toUpperCase(),
                    cover: coverSrc,
                    progress
                });
            } catch (err) { console.error("Error indexando:", file); }
        }
    }
    return libraryData.sort((a, b) => (b.progress.lastRead || 0) - (a.progress.lastRead || 0));
});

// --- APERTURA DE LIBRO ---
ipcMain.handle('open-book-session', async (e, filePath) => {
    try {
        const ext = path.extname(filePath).toLowerCase();
        
        // Reset sesión
        currentBookSession = { filePath, type: null, entries: [], zipInstance: null, rarBuffer: null };

        if (ext === '.pdf') {
            return { type: 'pdf', total: 0, path: filePath }; 
        }
        
        let entries = [];
        
        if (ext === '.cbz') {
            const zip = new AdmZip(filePath);
            currentBookSession.zipInstance = zip; // Guardamos instancia
            entries = zip.getEntries()
                .filter(e => !e.isDirectory && isImage(e.entryName))
                .map(e => e.entryName)
                .sort(naturalSort);
            
            currentBookSession.type = 'cbz';
        } 
        else if (ext === '.cbr') {
            const buf = fs.readFileSync(filePath);
            currentBookSession.rarBuffer = buf; // Guardamos buffer
            
            // Extraer solo la lista de archivos primero
            const ex = await createExtractorFromData({ data: buf });
            const list = [...ex.getFileList().fileHeaders]
                .filter(h => !h.flags.directory && isImage(h.name))
                .map(h => h.name)
                .sort(naturalSort);
            
            entries = list;
            currentBookSession.type = 'cbr';
        }

        currentBookSession.entries = entries;
        const fileId = getFileId(filePath);
        const saved = store.get(`progress.${fileId}`);
        
        return { 
            type: 'images', 
            total: entries.length, 
            startPage: saved ? saved.current : 0,
            name: path.basename(filePath)
        };

    } catch (err) {
        console.error("Error opening book:", err);
        return { type: 'error' };
    }
});

// --- OBTENER PÁGINA (Optimizado) ---
ipcMain.handle('get-page-image', async (e, index) => {
    try {
        // Validaciones de seguridad
        if (!currentBookSession.entries || index < 0 || index >= currentBookSession.entries.length) return null;
        
        const entryName = currentBookSession.entries[index];

        if (currentBookSession.type === 'cbz') {
            // AdmZip es síncrono, pero rápido si el zip está abierto
            const entry = currentBookSession.zipInstance.getEntry(entryName);
            if (entry) {
                return `data:image/jpeg;base64,${entry.getData().toString('base64')}`;
            }
        } 
        else if (currentBookSession.type === 'cbr') {
            // CBR es pesado. Creamos extractor solo para este archivo específico si es posible
            // Nota: node-unrar-js requiere recrear el extractor o usar iteradores complejos.
            // Mantenemos la creación pero aseguramos manejo de errores.
            const ex = await createExtractorFromData({ data: currentBookSession.rarBuffer });
            const extracted = ex.extract({ files: [entryName] });
            const f = [...extracted.files][0]; // Usar spread para iterador
            
            if (f && f.extraction) {
                return `data:image/jpeg;base64,${Buffer.from(f.extraction).toString('base64')}`;
            }
        }
    } catch (err) { 
        console.error("Error fetching page:", err); 
        return null; // Devuelve null para que el frontend pueda reintentar o mostrar error
    }
    return null;
});

// Cache Covers
ipcMain.handle('save-cover-cache', async (e, { id, dataUrl }) => {
    try {
        if(!dataUrl) return null;
        const base64Data = dataUrl.replace(/^data:image\/\w+;base64,/, "");
        const buf = Buffer.from(base64Data, 'base64');
        const dest = path.join(COVERS_DIR, `${id}.jpg`);
        fs.writeFileSync(dest, buf);
        return `file://${dest}`;
    } catch { return null; }
});

ipcMain.handle('save-progress', (e, d) => {
    if(!d.filePath) return;
    store.set(`progress.${getFileId(d.filePath)}`, { ...d, lastRead: Date.now() });
});

ipcMain.handle('add-folder', async () => {
    const r = await dialog.showOpenDialog(mainWindow, { properties: ['openDirectory'] });
    if (!r.canceled && r.filePaths.length > 0) {
        const c = store.get('libraryPaths') || [];
        if (!c.includes(r.filePaths[0])) { 
            c.push(r.filePaths[0]); 
            store.set('libraryPaths', c); 
        }
        return c;
    }
    return null;
});

ipcMain.handle('remove-folder', (e, p) => { 
    const n = (store.get('libraryPaths')||[]).filter(x=>x!==p); 
    store.set('libraryPaths', n); 
    return n; 
});

ipcMain.handle('clear-cache', () => { 
    try { 
        fs.rmSync(COVERS_DIR, {recursive:true, force:true}); 
        fs.mkdirSync(COVERS_DIR); 
        return true;
    } catch { return false; } 
});