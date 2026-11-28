const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const compiler = process.argv[2] || path.join(os.homedir(), '.platformio', 'packages',
    'toolchain-xtensa-esp32', 'bin', 'xtensa-esp32-elf-g++.exe');
const production = fs.readFileSync(path.join(root, 'src', 'DeviceManager.cpp'), 'utf8');
function extract(signature) {
    const start = production.indexOf(signature);
    assert.notEqual(start, -1, signature);
    const open = production.indexOf('{', start);
    let end = open + 1, depth = 1;
    while (depth && end < production.length) {
        if (production[end] === '{') depth++;
        if (production[end] === '}') depth--;
        end++;
    }
    assert.equal(depth, 0);
    return production.slice(start, end);
}
const hardware = extract('static bool sameDeviceHardware(')
    .replace('static bool', 'constexpr bool').replace(/memcmp\(/g, 'compare(');
const logical = extract('static bool sameDeviceFunction(').replace('static bool', 'constexpr bool');
let update = extract('void DeviceManager::parseDeviceDefinition()');
update = 'constexpr void update(DeviceDefinition dev) {\n' + update.slice(update.indexOf('if (dev.invalidSlot'));
update = update.replace('memcpy(&target, &original, sizeof(target))', 'target = original')
    .replace('memcpy(target.hw.address, dev.address, 8);', 'for (int i = 0; i < 8; ++i) target.hw.address[i] = dev.address[i];')
    .replace('clear((uint8_t*)&target, sizeof(target));', 'target = {};')
    .replace(/deviceManager\./g, '');
assert.ok(!update.includes('memcpy('));

// Exercise production update control flow at compile time. JSON decoding and actual
// hardware installation are mocked; runtime function ownership is tracked explicitly.
const source = `
#include <cstdint>
#include <cstddef>
#define ESP8266_ONE
#define MAX_DEVICE_SLOT 16
#define BREWPI_DS2413 1
#define EnableDHTSensorSupport 1
#define assignIfSetMacro(value,target,type) if ((value)>=0) target = (type)value
using DeviceFunction = int;
using DeviceHardware = int;
enum { DEVICE_NONE = 0, DEVICE_CHAMBER_HEAT = 2, DEVICE_CHAMBER_COOL = 3 };
enum { DEVICE_HARDWARE_NONE = 0, DEVICE_HARDWARE_PIN = 1,
    DEVICE_HARDWARE_ONEWIRE_TEMP = 2, DEVICE_HARDWARE_ONEWIRE_2413 = 3,
    DEVICE_HARDWARE_ENVIRONMENT_TEMP = 6, DEVICE_HARDWARE_BME280 = 7,
    DEVICE_HARDWARE_BTHOME_HUMIDITY = 8, DEVICE_HARDWARE_BTHOME_THERMOMETER = 9,
    DEVICE_HARDWARE_RAPT_THERMOMETER = 10 };
enum { ERROR_DEVICE_DEFINITION_UPDATE_SPEC_INVALID = 1, ERROR_DEVICE_SOURCE_STALE,
    ERROR_DEVICE_SLOT_OCCUPIED, ERROR_DEVICE_HARDWARE_DUPLICATE,
    ERROR_DEVICE_FUNCTION_DUPLICATE, ERROR_DEVICE_STORAGE_FAILED };
struct DeviceConfig {
    uint8_t chamber = 0, beer = 0;
    DeviceFunction deviceFunction = 0;
    DeviceHardware deviceHardware = 0;
    struct {
        uint8_t pinNr = 0, humiditySensorType = 0, pio = 0;
        int8_t calibration = 0;
        bool invert = false, deactivate = false;
        uint8_t address[8] = {};
    } hw;
};
struct DeviceDefinition {
    int8_t id = -1, sourceSlot = -2, chamber = -1, beer = -1;
    int8_t deviceFunction = -1, deviceHardware = -1, pinNr = -1;
    int8_t hsensorType = -1, pio = -1, calibrationAdjust = -1, invert = -1, deactivate = -1;
    uint8_t address[8] = {255};
    bool invalidSlot = false;
};
constexpr int compare(const uint8_t* a, const uint8_t* b, size_t count) {
    for (size_t i = 0; i < count; ++i) if (a[i] != b[i]) return 1;
    return 0;
}
constexpr void assignIfSet(int8_t value, uint8_t* target) { if (value >= 0) *target = value; }
${hardware}
${logical}
struct Store {
    DeviceConfig records[16] = {};
    bool fail = false;
    int writes = 0;
    constexpr bool fetchDevice(DeviceConfig& target, int slot) {
        if (slot < 0 || slot >= 16) return false;
        target = records[slot]; return true;
    }
    constexpr bool updateDevice(const DeviceConfig& target, int slot, int source) {
        ++writes;
        if (fail) return false;
        records[slot] = target;
        if (source >= 0) records[source] = {};
        return true;
    }
};
struct Link {
    bool success = false;
    constexpr void printResponse(char response) { success = response == 'U'; }
    constexpr void printNewLine() {}
};
struct Harness {
    Store eepromManager;
    Link piLink;
    int error = 0, mutations = 0;
    bool active[19] = {};
    constexpr void logError(int code) { error = code; }
    constexpr bool isDeviceValid(DeviceConfig&, DeviceConfig&, int) { return true; }
    constexpr void uninstallDevice(const DeviceConfig& config) {
        if (config.deviceFunction) { active[config.deviceFunction] = false; ++mutations; }
    }
    constexpr void installDevice(const DeviceConfig& config) {
        if (config.deviceFunction && !config.hw.deactivate) { active[config.deviceFunction] = true; ++mutations; }
    }
    constexpr void beginDeviceOutput() {}
    constexpr void printDevice(int, DeviceConfig&, void*) {}
    ${update}
};
constexpr DeviceConfig cooling(int pin = 14) {
    DeviceConfig c; c.chamber = 1; c.deviceFunction = DEVICE_CHAMBER_COOL;
    c.deviceHardware = DEVICE_HARDWARE_PIN; c.hw.pinNr = pin; c.hw.invert = true;
    return c;
}
constexpr bool check(int scenario) {
    Harness h;
    h.eepromManager.records[4] = cooling(); h.active[DEVICE_CHAMBER_COOL] = true;
    DeviceDefinition d; d.id = 6; d.sourceSlot = 4;
    switch (scenario) {
    case 0: // Move keeps settings and clears the source in one persistence operation.
        h.update(d);
        return !h.error && h.piLink.success && h.eepromManager.writes == 1 &&
            !h.eepromManager.records[4].deviceFunction && h.eepromManager.records[6].hw.invert && h.active[3];
    case 1: // Disabled destinations are still occupied.
        h.eepromManager.records[6] = cooling(16); h.eepromManager.records[6].hw.deactivate = true;
        h.update(d);
        return h.error == ERROR_DEVICE_SLOT_OCCUPIED && !h.eepromManager.writes && !h.mutations && !h.piLink.success;
    case 2: // Remove the pre-existing duplicate, reinstall the saved survivor immediately.
        h.eepromManager.records[6] = cooling(); d.sourceSlot = 6; d.deviceFunction = DEVICE_NONE;
        h.update(d);
        return !h.error && h.piLink.success && !h.eepromManager.records[6].deviceFunction &&
            h.eepromManager.records[4].deviceFunction == 3 && h.active[3] && h.mutations >= 3;
    case 3: // Legacy partial calibration update retains the other fields.
        d.id = 4; d.sourceSlot = -2; d.calibrationAdjust = 6;
        h.update(d);
        return !h.error && h.piLink.success && h.eepromManager.records[4].hw.calibration == 6 && h.eepromManager.records[4].hw.invert;
    case 4: // A stale identity cannot delete a replaced source.
        d.id = 4; d.deviceFunction = DEVICE_NONE; d.deviceHardware = DEVICE_HARDWARE_PIN; d.pinNr = 16;
        h.update(d);
        return h.error == ERROR_DEVICE_SOURCE_STALE && !h.eepromManager.writes && !h.mutations;
    case 5: // Failed persistence must leave runtime ownership unchanged and emit no success.
        h.eepromManager.fail = true; h.update(d);
        return h.error == ERROR_DEVICE_STORAGE_FAILED && !h.mutations && h.active[3] && !h.piLink.success && h.eepromManager.records[4].deviceFunction == 3;
    case 6: // Duplicate hardware is rejected even when a different function is selected.
        d.sourceSlot = -1; d.chamber = 1; d.deviceFunction = DEVICE_CHAMBER_HEAT;
        d.deviceHardware = DEVICE_HARDWARE_PIN; d.pinNr = 14; h.update(d);
        return h.error == ERROR_DEVICE_HARDWARE_DUPLICATE && !h.eepromManager.writes;
    case 7: // Duplicate function is rejected even with distinct hardware.
        d.sourceSlot = -1; d.chamber = 1; d.deviceFunction = DEVICE_CHAMBER_COOL;
        d.deviceHardware = DEVICE_HARDWARE_PIN; d.pinNr = 16; h.update(d);
        return h.error == ERROR_DEVICE_FUNCTION_DUPLICATE && !h.eepromManager.writes;
    case 8: // Deleting follows the original slot, not a changed selector.
        d.deviceFunction = DEVICE_NONE; h.update(d);
        return !h.error && !h.eepromManager.records[4].deviceFunction && !h.eepromManager.records[6].deviceFunction && !h.active[3];
    case 9: // Explicit new configuration cannot overwrite an existing slot.
        d.id = 4; d.sourceSlot = -1; h.update(d);
        return h.error == ERROR_DEVICE_SLOT_OCCUPIED && !h.eepromManager.writes;
    case 10:
        d.sourceSlot = 5; h.update(d);
        return h.error == ERROR_DEVICE_SOURCE_STALE && !h.eepromManager.writes;
    }
    return false;
}
${Array.from({ length: 11 }, (_, i) => `static_assert(check(${i}), "Device update scenario ${i}");`).join('\n')}
`;
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bpl-device-updates-'));
try {
    const file = path.join(directory, 'updates.cpp');
    fs.writeFileSync(file, source);
    execFileSync(compiler, ['-std=c++14', '-c', file, '-o', path.join(directory, 'updates.o')], { stdio: 'inherit' });
    console.log('PASS: 11 C++ device update checks, including duplicate cooling survivor reconciliation');
} finally {
    fs.rmSync(directory, { recursive: true, force: true });
}
