import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

test('document loading retains error fields and removes its callback on success or failure', { skip: process.platform === 'win32' }, t => {
  const directory = mkdtempSync(join(tmpdir(), 'kit-load-diagnostics-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const source = join(directory, 'load.cxx'), executable = join(directory, 'load');
  // The unit mock owns only the office callback; platform builds compile the pinned Core API.
  mkdirSync(join(directory, 'LibreOfficeKit'));
  writeFileSync(join(directory, 'LibreOfficeKit/LibreOfficeKit.h'), `#pragma once
using LibreOfficeKitCallback = void (*)(int, const char*, void*);
struct LibreOfficeKit;
struct LibreOfficeKitClass { void (*registerCallback)(LibreOfficeKit*, LibreOfficeKitCallback, void*); };
struct LibreOfficeKit { LibreOfficeKitClass* pClass; };
`);
  writeFileSync(join(directory, 'LibreOfficeKit/LibreOfficeKitEnums.h'), `#pragma once
enum { LOK_CALLBACK_STATUS_INDICATOR_START = 9, LOK_CALLBACK_STATUS_INDICATOR_SET_VALUE = 10,
    LOK_CALLBACK_STATUS_INDICATOR_FINISH = 11, LOK_CALLBACK_ERROR = 22 };
`);
  writeFileSync(source, `#include "load-diagnostics.hxx"
#include <stdexcept>
#include <cassert>
struct Office : LibreOfficeKit {
    LibreOfficeKitCallback callback = nullptr;
    void* data = nullptr;
};
static int reports = 0;
int main() {
    LibreOfficeKitClass api{};
    api.registerCallback = [](LibreOfficeKit* pointer, LibreOfficeKitCallback callback, void* data) {
        auto* office = static_cast<Office*>(pointer);
        office->callback = callback; office->data = data;
    };
    Office office; office.pClass = &api;
    const char* detail = R"({"classification":"error","kind":"io","code":42,"message":"cannot read"})";
    {
        dsh::LoadDiagnostics loading(&office);
        assert(office.callback && office.data);
        office.callback(LOK_CALLBACK_STATUS_INDICATOR_SET_VALUE, "20", office.data);
        assert(loading.error().empty());
        office.callback(LOK_CALLBACK_ERROR, detail, office.data);
        office.callback(LOK_CALLBACK_STATUS_INDICATOR_FINISH, nullptr, office.data);
        assert(loading.error() == detail && reports == 0);
    }
    assert(!office.callback && !office.data);
    try {
        dsh::LoadDiagnostics loading(&office, [](int, const char* payload) { assert(payload); ++reports; });
        office.callback(LOK_CALLBACK_STATUS_INDICATOR_START, nullptr, office.data);
        office.callback(LOK_CALLBACK_ERROR, detail, office.data);
        throw std::runtime_error(loading.error());
    } catch (const std::runtime_error& error) { assert(std::string(error.what()) == detail); }
    assert(reports == 2 && !office.callback && !office.data);
}
`);
  const compile = spawnSync('c++', ['-std=c++17', '-I', fileURLToPath(new URL('../engine/native/', import.meta.url)),
    '-I', directory, source, '-o', executable], { encoding: 'utf8', timeout: 30000 });
  assert.equal(compile.status, 0, compile.stderr);
  const result = spawnSync(executable, [], { encoding: 'utf8', timeout: 10000 });
  assert.equal(result.status, 0, result.stderr);
});
