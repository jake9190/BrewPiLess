const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

async function main() {
    let enabled = false;
    let backupBlob;
    const sent = [];
    const alerts = [];
    const timers = new Map();
    let nextTimer = 1;
    let refreshes = 0;
    const handlers = {};
    const fields = {
        'select.slot-select': { value: '2' },
        'select.device-function': { value: '2' },
        'select.device-pintype': { value: '1' },
        'input.device-enabled': { get checked() { return enabled; } }
    };
    const context = {
        console, Blob,
        alert: message => alerts.push(message),
        setTimeout: callback => { const id = nextTimer++; timers.set(id, callback); return id; },
        clearTimeout: id => timers.delete(id),
        document: { querySelectorAll: () => [{ querySelector: selector => fields[selector] }] },
        BWF: {
            on: (key, handler) => { handlers[key] = handler; },
            send: message => sent.push(message)
        }
    };
    vm.createContext(context);
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'htmljs', 'src', 'js', 'script-setup.js'), 'utf8'), context);
    context.list = () => { refreshes++; };
    context.blockscreen = () => {};
    context.unblockscreen = () => {};
    context.download = blob => { backupBlob = blob; };
    context.installed_list = [{ i: 2, c: 1, b: 0, f: 2, h: 1, p: 5, x: 1, d: 1 }];

    let checkbox;
    const template = {
        cloneNode: () => ({
            querySelector: () => ({ parentNode: { appendChild: () => {} } }),
            querySelectorAll: () => []
        })
    };
    context.window = { board: 'e', pinContainer: template };
    context.document.createElement = tag => {
        const element = { appendChild: () => {} };
        if (tag === 'input') checkbox = element;
        return element;
    };
    context.document.createTextNode = text => text;
    context.document.getElementById = () => ({ appendChild: () => {} });
    for (const [deactivated, expected] of [[undefined, true], [0, true], [1, false]]) {
        context.devices.add(0, { i: 2, f: 2, h: 1, p: 5, x: 1, d: deactivated });
        assert.equal(checkbox.checked, expected);
        assert.equal(checkbox.className, 'device-enabled');
    }

    assert.equal(context.cmdfrom(0).d, 1);
    enabled = true;
    assert.equal(context.cmdfrom(0).d, 0);
    assert.equal(context.cmdfrom(0).p, 5);
    assert.equal(context.cmdfrom(0).f, 2);
    context.backup();
    assert.equal(JSON.parse(await backupBlob.text())[0].d, 1);
    context.installed_list[0].d = 0;
    context.backup();
    assert.equal(JSON.parse(await backupBlob.text())[0].d, 0);

    context.restoreJson([{ i: 2 }, { i: 3, d: 1 }]);
    assert.equal(JSON.parse(sent[0].slice(1)).d, 0);
    handlers.U();
    assert.equal(JSON.parse(sent[1].slice(1)).d, 1);
    handlers.U();
    assert.equal(handlers.U, null);

    assert.equal(timers.size, 0);
    assert.equal(refreshes, 1);
    assert.equal(context.cmdfrom(0).o, 2);
    fields['select.slot-select'].value = '6';
    context.device_apply(0);
    assert.equal(JSON.parse(sent.at(-1).slice(1)).o, 2);
    assert.equal(JSON.parse(sent.at(-1).slice(1)).i, 6);
    handlers.U();
    assert.equal(refreshes, 2);
    assert.equal(timers.size, 0);

    context.installed_list.push({ i: 6, f: 3, d: 1 });
    let count = sent.length;
    context.device_apply(0);
    assert.equal(sent.length, count, 'Disabled occupied slots must be protected');
    assert.match(alerts.at(-1), /occupied/i);
    fields['select.device-function'].value = '0';
    context.device_apply(0);
    assert.equal(JSON.parse(sent.at(-1).slice(1)).i, 2, 'Removal uses the original slot');
    handlers.U();
    fields['select.device-function'].value = '2';
    fields['select.slot-select'].value = '2';
    context.device_apply(0);
    handlers.D({ logID: 11 });
    assert.equal(handlers.U, null);
    assert.equal(handlers.D, null);
    assert.equal(timers.size, 0);
    context.deviceError({ logID: 999 });
    assert.match(alerts.at(-1), /failed/);

    const addressedDevice = { i: 2, c: 1, b: 0, f: 2, h: 9, p: 0, a: 'AABBCCDDEEFF', n: 1, s: 2, j: 0.5, x: 1 };
    context.installed_list = [addressedDevice];
    assert.equal(context.cmdfrom(0).a, addressedDevice.a, 'Commands preserve BLE and generic addresses');
    context.backup();
    assert.deepEqual(JSON.parse(await backupBlob.text())[0], { ...addressedDevice, d: 0 }, 'Backup preserves identity, channel and calibration');
    context.installed_list = [];
    context.available_list = [{ i: -1, h: 1, p: 5 }];
    assert.equal(context.cmdfrom(0).o, -1);
    fields['select.slot-select'].value = '-1';
    count = sent.length;
    context.device_apply(0);
    assert.equal(sent.length, count);
    fields['select.slot-select'].value = '2';
    for (const invalid of [null, {}, [{ i: -1 }], [{ i: 16 }], [{ i: 2.5 }], [{ i: 2 }, { i: 2 }]]) {
        context.restoreJson(invalid);
        assert.equal(sent.length, count);
    }
    context.restoreJson([]);
    assert.equal(sent.length, count);
    const backup = [{ i: 2, o: 6 }, { i: 3 }];
    context.restoreJson(backup);
    assert.equal(JSON.parse(sent.at(-1).slice(1)).o, undefined);
    assert.equal(backup[0].o, 6, 'Restore must not mutate the backup');
    count = sent.length;
    handlers.D({ logID: 12, V: [] });
    assert.equal(sent.length, count, 'Restore stops on rejection');
    assert.equal(timers.size, 0);
    assert.equal(handlers.U, null);
    context.restoreJson([{ i: 2 }]);
    [...timers.values()][0]();
    assert.equal(handlers.U, null);
    assert.equal(handlers.D, null);
    assert.equal(timers.size, 0);
    assert.match(alerts.at(-1), /partially restored/);
    console.log('PASS: device setup, source-aware moves, occupied slots, removal, errors, restore validation and cleanup');
}

main().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
