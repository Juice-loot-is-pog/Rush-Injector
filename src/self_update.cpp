#include "self_update.h"
#include <winhttp.h>
#include <bcrypt.h>
#include <algorithm>
#include <chrono>
#include <cstring>
#include <cwctype>
#include <filesystem>
#include <fstream>
#include <iterator>
#include <memory>
#include <regex>

namespace {
constexpr size_t MaxExecutableBytes = 64 * 1024 * 1024;
constexpr size_t MaxReleaseJsonBytes = 1024 * 1024;
constexpr wchar_t ReleasePath[] = L"/repos/Juice-loot-is-pog/Rush-Injector/releases/latest";
constexpr char DownloadPrefix[] = "https://github.com/Juice-loot-is-pog/Rush-Injector/releases/download/";

struct InternetCloser { void operator()(void* handle) const { if (handle) WinHttpCloseHandle(handle); } };
using Internet = std::unique_ptr<void,InternetCloser>;

std::wstring Widen(const std::string& text) { return std::wstring(text.begin(),text.end()); }
std::string Escape(const std::string& text) { return std::regex_replace(text,std::regex(R"([.^$|()\[\]{}*+?\\])"),R"(\$&)"); }

struct HttpBody { DWORD error = ERROR_SUCCESS; DWORD status = 0; std::vector<unsigned char> bytes; };

// GETs an HTTPS URL, following at most five redirects and only to trusted GitHub hosts.
HttpBody HttpGet(std::wstring url, size_t limit, const std::function<bool(size_t)>& progress, DWORD timeoutMs) {
    HttpBody result;
    Internet session(WinHttpOpen(L"Rush-Injector-Update",WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY,nullptr,nullptr,0));
    if (!session) { result.error = GetLastError(); return result; }
    WinHttpSetTimeouts(session.get(),5000,10000,10000,30000);
    const auto started = std::chrono::steady_clock::now();
    for (int hop = 0; hop < 6; ++hop) {
        URL_COMPONENTS parts{}; parts.dwStructSize = sizeof(parts);
        parts.dwHostNameLength = parts.dwUrlPathLength = parts.dwExtraInfoLength =
            parts.dwUserNameLength = parts.dwPasswordLength = static_cast<DWORD>(-1);
        if (url.size() > 4096 || !WinHttpCrackUrl(url.c_str(),static_cast<DWORD>(url.size()),0,&parts) ||
            parts.nScheme != INTERNET_SCHEME_HTTPS || parts.dwUserNameLength || parts.dwPasswordLength) {
            result.error = ERROR_INVALID_PARAMETER; return result;
        }
        std::wstring host(parts.lpszHostName,parts.dwHostNameLength);
        std::transform(host.begin(),host.end(),host.begin(),[](wchar_t c) { return std::towlower(c); });
        if (!TrustedReleaseAssetHost(host)) { result.error = ERROR_ACCESS_DENIED; return result; }
        const std::wstring path = std::wstring(parts.lpszUrlPath,parts.dwUrlPathLength) +
            std::wstring(parts.lpszExtraInfo ? parts.lpszExtraInfo : L"",parts.dwExtraInfoLength);
        Internet connection(WinHttpConnect(session.get(),host.c_str(),parts.nPort,0));
        if (!connection) { result.error = GetLastError(); return result; }
        Internet request(WinHttpOpenRequest(connection.get(),L"GET",path.c_str(),nullptr,nullptr,
            WINHTTP_DEFAULT_ACCEPT_TYPES,WINHTTP_FLAG_SECURE));
        if (!request) { result.error = GetLastError(); return result; }
        DWORD redirects = WINHTTP_OPTION_REDIRECT_POLICY_NEVER;
        if (!WinHttpSetOption(request.get(),WINHTTP_OPTION_REDIRECT_POLICY,&redirects,sizeof(redirects))) {
            result.error = GetLastError(); return result;
        }
        const bool api = host == L"api.github.com";
        if (!WinHttpSendRequest(request.get(),api ? L"Accept: application/vnd.github+json\r\n" : WINHTTP_NO_ADDITIONAL_HEADERS,
                api ? static_cast<DWORD>(-1L) : 0,nullptr,0,0,0) ||
            !WinHttpReceiveResponse(request.get(),nullptr)) { result.error = GetLastError(); return result; }
        DWORD size = sizeof(result.status);
        if (!WinHttpQueryHeaders(request.get(),WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,nullptr,
            &result.status,&size,nullptr)) { result.error = GetLastError(); return result; }
        if (result.status == 301 || result.status == 302 || result.status == 303 ||
            result.status == 307 || result.status == 308) {
            DWORD length = 0;
            WinHttpQueryHeaders(request.get(),WINHTTP_QUERY_LOCATION,nullptr,nullptr,&length,nullptr);
            if (!length || length > 8192) { result.error = ERROR_BAD_NET_RESP; return result; }
            std::wstring location(length / sizeof(wchar_t),L'\0');
            if (!WinHttpQueryHeaders(request.get(),WINHTTP_QUERY_LOCATION,nullptr,location.data(),&length,nullptr)) {
                result.error = GetLastError(); return result;
            }
            location.resize(length / sizeof(wchar_t));
            url = location;
            continue;
        }
        if (result.status != 200) { result.error = ERROR_BAD_NET_RESP; return result; }
        unsigned char chunk[65536]; DWORD count = 0;
        for (;;) {
            if (progress && !progress(result.bytes.size())) { result.error = ERROR_CANCELLED; return result; }
            if (std::chrono::steady_clock::now() - started > std::chrono::milliseconds(timeoutMs)) {
                result.error = ERROR_TIMEOUT; return result;
            }
            if (!WinHttpReadData(request.get(),chunk,sizeof(chunk),&count)) { result.error = GetLastError(); return result; }
            if (!count) return result;
            if (result.bytes.size() + count > limit) { result.error = ERROR_FILE_TOO_LARGE; return result; }
            result.bytes.insert(result.bytes.end(),chunk,chunk + count);
        }
    }
    result.error = ERROR_BAD_NET_RESP;
    return result;
}
SelfUpdateResult Fail(DWORD error, const wchar_t* message) { return {error ? error : ERROR_GEN_FAILURE,message}; }
}

std::optional<std::array<int,3>> ParseInjectorVersion(const std::string& text) {
    std::smatch match;
    if (!std::regex_match(text,match,std::regex("v?([0-9]{1,6})\\.([0-9]{1,6})\\.([0-9]{1,6})"))) return {};
    return std::array<int,3>{std::stoi(match[1]),std::stoi(match[2]),std::stoi(match[3])};
}

std::optional<InjectorRelease> ParseInjectorRelease(const std::string& json) {
    std::smatch match;
    if (!std::regex_search(json,match,std::regex("\"tag_name\"\\s*:\\s*\"(v?[0-9]{1,6}\\.[0-9]{1,6}\\.[0-9]{1,6})\""))) return {};
    const std::string tag = match[1];
    const auto version = ParseInjectorVersion(tag);
    if (!version) return {};
    // Both assets must be listed under this exact tag in the official repository.
    const std::string base = std::string(DownloadPrefix) + tag + "/";
    const std::string exe = base + "Rush-Injector.exe", sum = exe + ".sha256";
    const auto listed = [&](const std::string& url) {
        return std::regex_search(json,std::regex("\"browser_download_url\"\\s*:\\s*\"" + Escape(url) + "\""));
    };
    if (!listed(exe) || !listed(sum)) return {};
    InjectorRelease release;
    release.version = *version;
    release.tag = Widen(tag[0] == 'v' ? tag.substr(1) : tag);
    release.exeUrl = Widen(exe);
    release.checksumUrl = Widen(sum);
    return release;
}

bool TrustedReleaseAssetHost(const std::wstring& host) {
    if (host == L"api.github.com" || host == L"github.com") return true;
    const std::wstring suffix = L".githubusercontent.com";
    return host.size() > suffix.size() && host.compare(host.size() - suffix.size(),suffix.size(),suffix) == 0 &&
        host.find_first_not_of(L"abcdefghijklmnopqrstuvwxyz0123456789-.") == std::wstring::npos;
}

bool ValidX64Executable(const std::vector<unsigned char>& bytes) {
    if (bytes.size() < sizeof(IMAGE_DOS_HEADER) || bytes.size() > MaxExecutableBytes) return false;
    IMAGE_DOS_HEADER dos{}; std::memcpy(&dos,bytes.data(),sizeof(dos));
    if (dos.e_magic != IMAGE_DOS_SIGNATURE || dos.e_lfanew < static_cast<LONG>(sizeof(dos)) ||
        static_cast<size_t>(dos.e_lfanew) > bytes.size() - sizeof(DWORD) - sizeof(IMAGE_FILE_HEADER)) return false;
    DWORD signature; IMAGE_FILE_HEADER header{};
    std::memcpy(&signature,bytes.data() + dos.e_lfanew,sizeof(signature));
    std::memcpy(&header,bytes.data() + dos.e_lfanew + sizeof(signature),sizeof(header));
    return signature == IMAGE_NT_SIGNATURE && header.Machine == IMAGE_FILE_MACHINE_AMD64 &&
        (header.Characteristics & IMAGE_FILE_EXECUTABLE_IMAGE) && !(header.Characteristics & IMAGE_FILE_DLL);
}

std::wstring UpdateSha256(const std::vector<unsigned char>& bytes) {
    if (bytes.size() > MaxExecutableBytes) return {};
    BCRYPT_ALG_HANDLE algorithm = nullptr;
    if (BCryptOpenAlgorithmProvider(&algorithm,BCRYPT_SHA256_ALGORITHM,nullptr,0) < 0) return {};
    unsigned char digest[32]{};
    const NTSTATUS status = BCryptHash(algorithm,nullptr,0,const_cast<PUCHAR>(bytes.data()),
        static_cast<ULONG>(bytes.size()),digest,sizeof(digest));
    BCryptCloseAlgorithmProvider(algorithm,0);
    if (status < 0) return {};
    static constexpr wchar_t digits[] = L"0123456789abcdef";
    std::wstring text; text.reserve(64);
    for (unsigned char value : digest) { text += digits[value >> 4]; text += digits[value & 15]; }
    return text;
}

std::wstring ParseChecksumFile(const std::string& text) {
    std::smatch match;
    if (!std::regex_match(text,match,std::regex("\\s*([0-9a-fA-F]{64})(\\s+\\*?Rush-Injector\\.exe)?\\s*"))) return {};
    std::wstring digest = Widen(match[1]);
    std::transform(digest.begin(),digest.end(),digest.begin(),[](wchar_t c) { return std::towlower(c); });
    return digest;
}

std::optional<InjectorRelease> FetchLatestInjectorRelease() {
    const auto body = HttpGet(std::wstring(L"https://api.github.com") + ReleasePath,MaxReleaseJsonBytes,{},15000);
    if (body.error != ERROR_SUCCESS) return {};
    return ParseInjectorRelease(std::string(body.bytes.begin(),body.bytes.end()));
}

std::optional<bool> CheckInjectorUpdate() {
    const auto release = FetchLatestInjectorRelease();
    const auto current = ParseInjectorVersion(RUSH_INJECTOR_VERSION);
    if (!release || !current) return {};
    return release->version > *current;
}

SelfUpdateResult DownloadInjectorUpdate(const InjectorRelease& release, std::vector<unsigned char>& executable,
    const std::function<bool(size_t)>& progress) {
    executable.clear();
    const auto sum = HttpGet(release.checksumUrl,4096,{},30000);
    if (sum.error != ERROR_SUCCESS) return Fail(sum.error,L"The update checksum could not be downloaded.");
    const std::wstring expected = ParseChecksumFile(std::string(sum.bytes.begin(),sum.bytes.end()));
    if (expected.empty()) return Fail(ERROR_INVALID_DATA,L"The update checksum is invalid.");
    auto exe = HttpGet(release.exeUrl,MaxExecutableBytes,progress,180000);
    if (exe.error == ERROR_CANCELLED) return Fail(ERROR_CANCELLED,L"Update canceled.");
    if (exe.error == ERROR_FILE_TOO_LARGE) return Fail(exe.error,L"The update exceeds the size limit.");
    if (exe.error != ERROR_SUCCESS) return Fail(exe.error,L"The update could not be downloaded. Check your connection.");
    if (UpdateSha256(exe.bytes) != expected) return Fail(ERROR_INVALID_DATA,L"Update checksum verification failed.");
    if (!ValidX64Executable(exe.bytes)) return Fail(ERROR_BAD_EXE_FORMAT,L"The update is not a Windows x64 executable.");
    executable = std::move(exe.bytes);
    return {ERROR_SUCCESS,L"Update downloaded and verified."};
}

SelfUpdateResult InstallInjectorUpdate(const std::wstring& target, const std::vector<unsigned char>& executable) {
    if (!ValidX64Executable(executable)) return Fail(ERROR_BAD_EXE_FORMAT,L"The update is not a Windows x64 executable.");
    const std::wstring digest = UpdateSha256(executable);
    const std::wstring staged = target + L".new";
    std::error_code ec;
    std::filesystem::remove(staged,ec);
    {
        std::ofstream file(std::filesystem::path(staged),std::ios::binary | std::ios::trunc);
        file.write(reinterpret_cast<const char*>(executable.data()),static_cast<std::streamsize>(executable.size()));
        file.close();
        if (!file) {
            std::filesystem::remove(staged,ec);
            return Fail(ERROR_WRITE_FAULT,L"The update could not be saved next to Rush Injector. Move it to a folder you can write to.");
        }
    }
    {
        // Re-read what landed on disk so a truncated or altered write is never installed.
        std::ifstream check(std::filesystem::path(staged),std::ios::binary);
        std::vector<unsigned char> written((std::istreambuf_iterator<char>(check)),std::istreambuf_iterator<char>());
        if (UpdateSha256(written) != digest) {
            std::filesystem::remove(staged,ec);
            return Fail(ERROR_INVALID_DATA,L"The saved update failed verification.");
        }
    }
    // A running executable cannot be overwritten, but it can be renamed on the same volume.
    std::wstring aside = target + L".old";
    if (!DeleteFileW(aside.c_str()) && GetLastError() != ERROR_FILE_NOT_FOUND)
        aside += L"-" + std::to_wstring(GetTickCount64());
    if (!MoveFileExW(target.c_str(),aside.c_str(),MOVEFILE_WRITE_THROUGH)) {
        const DWORD error = GetLastError();
        std::filesystem::remove(staged,ec);
        return Fail(error,L"Rush Injector could not move its current version aside.");
    }
    if (!MoveFileExW(staged.c_str(),target.c_str(),MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) {
        const DWORD error = GetLastError();
        MoveFileExW(aside.c_str(),target.c_str(),MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH);
        std::filesystem::remove(staged,ec);
        return Fail(error,L"The update could not be installed. The current version was kept.");
    }
    return {ERROR_SUCCESS,L"Update installed."};
}

void CleanupInjectorUpdate(const std::wstring& target) {
    std::error_code ec;
    const std::filesystem::path path(target);
    const std::wstring old = path.filename().wstring() + L".old";
    for (const auto& entry : std::filesystem::directory_iterator(path.parent_path(),ec)) {
        const std::wstring name = entry.path().filename().wstring();
        if (name.size() >= old.size() && _wcsnicmp(name.c_str(),old.c_str(),old.size()) == 0 &&
            (name.size() == old.size() || name[old.size()] == L'-'))
            DeleteFileW(entry.path().c_str());
    }
    DeleteFileW((target + L".new").c_str());
}
