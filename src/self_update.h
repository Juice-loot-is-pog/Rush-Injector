#pragma once
#include <windows.h>
#include <array>
#include <functional>
#include <optional>
#include <string>
#include <vector>

// Native injector self-update: GitHub release lookup, verified download and in-place swap.
// No scripts or child shells are involved, so the executable never drops or runs PowerShell.

struct InjectorRelease {
    std::array<int,3> version{};
    std::wstring tag;          // e.g. "1.5.15" (no leading v)
    std::wstring exeUrl;       // https://github.com/<repo>/releases/download/v<tag>/Rush-Injector.exe
    std::wstring checksumUrl;  // same, with .sha256
};

struct SelfUpdateResult {
    DWORD error = ERROR_SUCCESS;
    std::wstring message;
};

// Pure helpers (unit tested).
std::optional<std::array<int,3>> ParseInjectorVersion(const std::string& text);
std::optional<InjectorRelease> ParseInjectorRelease(const std::string& json);
bool TrustedReleaseAssetHost(const std::wstring& host);
bool ValidX64Executable(const std::vector<unsigned char>& bytes);
std::wstring UpdateSha256(const std::vector<unsigned char>& bytes);
// Accepts "<hex>" or "<hex>  filename" checksum files; returns lowercase hex or empty.
std::wstring ParseChecksumFile(const std::string& text);

// Network.
std::optional<InjectorRelease> FetchLatestInjectorRelease();
// Returns true when the release is newer than the running build; empty when the check failed.
std::optional<bool> CheckInjectorUpdate();
SelfUpdateResult DownloadInjectorUpdate(const InjectorRelease& release, std::vector<unsigned char>& executable,
    const std::function<bool(size_t)>& progress);

// File system. Writes <target>.new, moves the running <target> aside to <target>.old and moves the
// new file into place, restoring the original if any step fails.
SelfUpdateResult InstallInjectorUpdate(const std::wstring& target, const std::vector<unsigned char>& executable);
// Removes leftovers from a previous update; safe to call on every start.
void CleanupInjectorUpdate(const std::wstring& target);
