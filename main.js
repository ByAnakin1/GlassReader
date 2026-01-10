const { app, BrowserWindow, ipcMain, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const AdmZip = require('adm-zip');
const { createExtractorFromData } = require('node-unrar-js');
const Store = require('electron-store');

const store = new Store();
let mainWindow;

// Cache covers
const COVERS_DIR = path.join(app.getPath('userData'), 'covers');
if (!fs.existsSync(COVERS_DIR)) fs.mkdirSync(COVERS_DIR);

// --- GESTIÓN DE INSTANCIA ÚNICA (Para abrir desde Explorer) ---
const gotTheLock = app.requestSingleInstanceLock();

if (!gotTheLock) {
    app.quit();
} else {
    app.on('second-instance', (event, commandLine, workingDirectory) => {
        // Alguien intentó abrir una segunda instancia, enfocamos la principal
        if (mainWindow) {
            if (mainWindow.isMinimized()) mainWindow.restore();
            mainWindow.focus();
            
            // Intentar abrir el archivo que se pasó como argumento
            const filePath = findFileInArgs(commandLine);
            if (filePath) {
                mainWindow.webContents.send('open-file-from-os', filePath);
            }
        }
    });

    app.whenReady().then(() => {
        createWindow();
        
        // Verificar si se abrió la app directamente con un archivo (Doble clic inicial)
        const filePath = findFileInArgs(process.argv);
        if (filePath) {
            // Esperar un poco a que cargue la ventana
            setTimeout(() => {
                mainWindow.webContents.send('open-file-from-os', filePath);
            }, 1500);
        }
    });
}

function findFileInArgs(argv) {
    // Buscar un argumento que termine en nuestras extensiones
    return argv.find(arg => arg.match(/\.(cbz|cbr|pdf)$/i));
}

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
const naturalSort = (a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });

function createWindow() {
    mainWindow = new BrowserWindow({
        width: 1280, height: 850, minWidth: 1000, minHeight: 700,
        title: 'GlassReader', 
        frame: false, 
        transparent: true, 
        backgroundColor: '#00000000',
        icon: path.join(__dirname, 'build/icon.ico'), // <--- AÑADE ESTA LÍNEA
        webPreferences: { nodeIntegration: true, contextIsolation: false, webSecurity: false }
    });
    mainWindow.loadFile('index.html');
}

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });

// --- IPC HANDLERS ---

ipcMain.on('window-control', (e, a) => {
    if (!mainWindow) return;
    if (a === 'min') mainWindow.minimize();
    if (a === 'max') mainWindow.isMaximized() ? mainWindow.unmaximize() : mainWindow.maximize();
    if (a === 'close') app.quit();
});

ipcMain.handle('get-settings', () => ({ paths: store.get('libraryPaths') || [] }));

// --- FAVORITOS ---
ipcMain.handle('toggle-favorite', (e, id) => {
    const favs = store.get('favorites') || [];
    let newFavs;
    if (favs.includes(id)) {
        newFavs = favs.filter(f => f !== id); // Quitar
    } else {
        newFavs = [...favs, id]; // Añadir
    }
    store.set('favorites', newFavs);
    return newFavs;
});

ipcMain.handle('get-favorites', () => store.get('favorites') || []);

// --- CARGA DE BIBLIOTECA ---
ipcMain.handle('load-library', async () => {
    const paths = store.get('libraryPaths') || [];
    const favorites = store.get('favorites') || [];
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
                
                const cachedCover = path.join(COVERS_DIR, `${fileId}.jpg`);
                let coverSrc = null;

                if (fs.existsSync(cachedCover)) {
                    coverSrc = `file://${cachedCover}`;
                } else {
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
                    progress,
                    isFavorite: favorites.includes(fileId) // Flag de favorito
                });
            } catch (err) { console.error("Error indexando:", file); }
        }
    }
    return libraryData.sort((a, b) => (b.progress.lastRead || 0) - (a.progress.lastRead || 0));
});

// --- APERTURA DE LIBRO ---
ipcMain.handle('open-book-session', async (e, filePath) => {
    try {
        console.log(">> Solicitud de apertura:", filePath); 

        // 1. Verificar archivo
        try {
            await fs.promises.access(filePath, fs.constants.R_OK);
        } catch (err) {
            return { type: 'error', message: 'No se encuentra el archivo (Revisa nombres con tildes)' };
        }

        // --- FEATURE: JUMP LIST (Recientes en barra de tareas) ---
        app.addRecentDocument(filePath);

        const ext = path.extname(filePath).toLowerCase();
        const fileId = getFileId(filePath);
        const saved = store.get(`progress.${fileId}`);
        const startPage = saved ? saved.current : 0;
        
        currentBookSession = { filePath, type: null, entries: [], zipInstance: null, rarBuffer: null };

        if (ext === '.pdf') {
            return { type: 'pdf', total: 0, path: filePath, startPage }; 
        }
        
        let entries = [];
        
        if (ext === '.cbz') {
            const zip = new AdmZip(filePath);
            currentBookSession.zipInstance = zip;
            entries = zip.getEntries()
                .filter(e => !e.isDirectory && isImage(e.entryName))
                .map(e => e.entryName)
                .sort(naturalSort);
            currentBookSession.type = 'cbz';
        } 
        else if (ext === '.cbr') {
            const buf = await fs.promises.readFile(filePath);
            currentBookSession.rarBuffer = buf;
            const ex = await createExtractorFromData({ data: buf });
            const list = [...ex.getFileList().fileHeaders]
                .filter(h => !h.flags.directory && isImage(h.name))
                .map(h => h.name)
                .sort(naturalSort);
            entries = list;
            currentBookSession.type = 'cbr';
        }

        if (entries.length === 0) {
             return { type: 'error', message: 'El archivo está vacío o dañado.' };
        }

        currentBookSession.entries = entries;
        
        return { 
            type: 'images', 
            total: entries.length, 
            startPage,
            name: path.basename(filePath)
        };

    } catch (err) {
        console.error("!! Error FATAL abriendo libro:", err);
        return { type: 'error', message: err.message || 'Error desconocido al abrir archivo' };
    }
});

// --- OBTENER PÁGINA ---
ipcMain.handle('get-page-image', async (e, index) => {
    try {
        if (!currentBookSession.entries || index < 0 || index >= currentBookSession.entries.length) return null;
        const entryName = currentBookSession.entries[index];

        if (currentBookSession.type === 'cbz') {
            const entry = currentBookSession.zipInstance.getEntry(entryName);
            if (entry) return `data:image/jpeg;base64,${entry.getData().toString('base64')}`;
        } 
        else if (currentBookSession.type === 'cbr') {
            const ex = await createExtractorFromData({ data: currentBookSession.rarBuffer });
            const extracted = ex.extract({ files: [entryName] });
            const f = [...extracted.files][0];
            if (f && f.extraction) return `data:image/jpeg;base64,${Buffer.from(f.extraction).toString('base64')}`;
        }
    } catch (err) { 
        console.error("Error obteniendo página:", err);
        return null; 
    }
    return null;
});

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