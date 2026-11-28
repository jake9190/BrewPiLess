const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const compiler = process.argv[2] || path.join(os.homedir(), '.platformio', 'packages',
    'toolchain-xtensa-esp32', 'bin', 'xtensa-esp32-elf-g++.exe');
const production = fs.readFileSync(path.join(root, 'src', 'FSEepromAccess.h'), 'utf8');
function extract(signature) {
    const start = production.indexOf(signature);
    assert.notEqual(start, -1, signature);
    const open = production.indexOf('{', start);
    let end = open + 1;
    let depth = 1;
    while (depth && end < production.length) {
        if (production[end] === '{') depth++;
        if (production[end] === '}') depth--;
        end++;
    }
    assert.equal(depth, 0);
    return production.slice(start, end);
}

// Evaluate the production save/recovery branches with deterministic filesystem failures.
// Payload serialization is stubbed; real filesystem integration still requires firmware builds.
const save = extract('static bool saveDeviceDefinition()')
    .replace('static bool saveDeviceDefinition()', 'constexpr bool saveDeviceDefinition(FakeFS& FileSystem)')
    .replace(/\(const uint8_t\*\)\s*devices/g, 'nullptr')
    .replace(/sizeof\(devices\)/g, 'deviceBytes')
    .replace(/(?<!\.)\b(remove|exists)\(/g, 'FileSystem.$1(');
const load = extract('static void loadDeviceDefinition()')
    .replace('static void loadDeviceDefinition()', 'constexpr void loadDeviceDefinition(FakeFS& FileSystem)')
    .replace(/readFromFile\(([^,]+),\s*\(char\*\)&devices,\s*sizeof\(devices\)\)/g, 'FileSystem.read($1)')
    .replace(/(?<!\.)\bremove\(/g, 'FileSystem.remove(')
    .replace('memset((char*)&devices,0,sizeof(devices));', 'FileSystem.loaded = 0;');
assert.ok(!load.includes('readFromFile('), 'All payload reads must be stubbed');
assert.match(extract('static bool readFromFile('), /file\.readBytes\(target, size\) == size/);
const zap = extract('static void zapData()');
assert.ok(zap.includes('remove(File_DeviceDefinition ".bak")'));
assert.ok(zap.includes('remove(File_DeviceDefinition ".tmp")'));

const source = `
#include <cstddef>
#include <cstdint>
#define File_DeviceDefinition "/eeprom_device_definition"
constexpr size_t deviceBytes = 16;
constexpr bool equal(const char* a, const char* b) {
    while (*a && *a == *b) { ++a; ++b; }
    return *a == *b;
}
struct FakeFS;
struct File {
    FakeFS* fs;
    constexpr explicit operator bool() const { return fs != nullptr; }
    constexpr size_t write(const uint8_t*, size_t);
    constexpr void close() {}
};
struct FakeFS {
    int final = 1, backup = 0, staging = 0, loaded = 0;
    bool replacing = false, openFails = false, shortWrite = false;
    unsigned failRenames = 0;
    int renameCalls = 0;
    constexpr int& entry(const char* name) {
        if (equal(name, File_DeviceDefinition)) return final;
        if (equal(name, File_DeviceDefinition ".bak")) return backup;
        return staging;
    }
    constexpr bool exists(const char* name) { return entry(name) != 0; }
    constexpr bool remove(const char* name) { entry(name) = 0; return true; }
    constexpr File open(const char* name, const char*) {
        if (openFails) return {nullptr};
        entry(name) = 2;
        return {this};
    }
    constexpr bool rename(const char* from, const char* to) {
        ++renameCalls;
        if ((failRenames & (1u << renameCalls)) || !exists(from) || (exists(to) && !replacing)) return false;
        entry(to) = entry(from);
        entry(from) = 0;
        return true;
    }
    constexpr bool read(const char* name) {
        // Negative entries represent truncated/unreadable files.
        if (entry(name) <= 0) return false;
        loaded = entry(name);
        return true;
    }
};
constexpr size_t File::write(const uint8_t*, size_t size) { return fs->shortWrite ? size - 1 : size; }
${save}
${load}
constexpr bool check(int scenario) {
    FakeFS fs;
    switch (scenario) {
    case 0: // SPIFFS: cannot replace an existing destination.
        return saveDeviceDefinition(fs) && fs.final == 2 && !fs.backup && !fs.staging && fs.renameCalls == 3;
    case 1: // LittleFS-style replacing rename.
        fs.replacing = true; fs.backup = 9;
        return saveDeviceDefinition(fs) && fs.final == 2 && !fs.backup && fs.renameCalls == 1;
    case 2:
        fs.openFails = true;
        return !saveDeviceDefinition(fs) && fs.final == 1;
    case 3:
        fs.shortWrite = true;
        return !saveDeviceDefinition(fs) && fs.final == 1 && !fs.staging;
    case 4: // Failure to preserve the original.
        fs.failRenames = 1u << 2;
        return !saveDeviceDefinition(fs) && fs.final == 1 && !fs.staging;
    case 5: // Failed promotion restores the original.
        fs.failRenames = 1u << 3;
        return !saveDeviceDefinition(fs) && fs.final == 1 && !fs.backup && !fs.staging;
    case 6: // Failed restoration leaves a recoverable backup.
        fs.failRenames = (1u << 3) | (1u << 4);
        if (saveDeviceDefinition(fs) || fs.final || fs.backup != 1 || fs.staging) return false;
        fs.failRenames = 0;
        loadDeviceDefinition(fs);
        return fs.loaded == 1 && fs.final == 1 && !fs.backup;
    case 7: // First save.
        fs.final = 0;
        return saveDeviceDefinition(fs) && fs.final == 2 && fs.renameCalls == 1;
    case 8: // Interrupted save before promotion.
        fs.final = 0; fs.backup = 1; fs.staging = 2;
        loadDeviceDefinition(fs);
        return fs.loaded == 1 && fs.final == 1 && !fs.backup;
    case 9: // Truncated final must not conceal a valid backup.
        fs.final = -1; fs.backup = 1;
        loadDeviceDefinition(fs);
        return fs.loaded == 1 && fs.final == 1 && !fs.backup;
    case 10: // Completed promotion wins over the previous backup.
        fs.final = 2; fs.backup = 1;
        loadDeviceDefinition(fs);
        return fs.loaded == 2 && fs.final == 2;
    case 11:
        fs.final = -1; fs.backup = -1;
        loadDeviceDefinition(fs);
        return fs.loaded == 0;
    }
    return false;
}
${Array.from({ length: 12 }, (_, i) => `static_assert(check(${i}), "Persistence scenario ${i}");`).join('\n')}
`;
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bpl-device-persistence-'));
try {
    const file = path.join(directory, 'persistence.cpp');
    fs.writeFileSync(file, source);
    execFileSync(compiler, ['-std=c++14', '-c', file, '-o', path.join(directory, 'persistence.o')], { stdio: 'inherit' });
    console.log('PASS: 12 C++ device persistence/recovery branch checks; short-read and erase guards');
} finally {
    fs.rmSync(directory, { recursive: true, force: true });
}
