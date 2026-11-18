#include "self_update.h"
#include <cstring>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <iterator>

namespace fs = std::filesystem;

static std::vector<unsigned char> FakeExecutable(bool dll = false, WORD machine = IMAGE_FILE_MACHINE_AMD64) {
    std::vector<unsigned char> image(256, 0x90);
    IMAGE_DOS_HEADER dos{}; dos.e_magic = IMAGE_DOS_SIGNATURE; dos.e_lfanew = 64;
    std::memcpy(image.data(), &dos, sizeof(dos));
    const DWORD signature = IMAGE_NT_SIGNATURE;
    std::memcpy(image.data() + 64, &signature, sizeof(signature));
    IMAGE_FILE_HEADER header{}; header.Machine = machine;
    header.Characteristics = IMAGE_FILE_EXECUTABLE_IMAGE | (dll ? IMAGE_FILE_DLL : 0);
    std::memcpy(image.data() + 68, &header, sizeof(header));
    return image;
}
static std::vector<unsigned char> ReadAll(const fs::path& path) {
    std::ifstream file(path, std::ios::binary);
    return {std::istreambuf_iterator<char>(file), std::istreambuf_iterator<char>()};
}

int main() {
    int failures = 0;
    auto check = [&](bool ok, const char* name) { std::cout << (ok ? "PASS " : "FAIL ") << name << '\n'; if (!ok) ++failures; };

    const std::string base = "https://github.com/Juice-loot-is-pog/Rush-Injector/releases/download/v1.6.0/";
    const std::string json = "{\"tag_name\": \"v1.6.0\", \"assets\": ["
        "{\"name\":\"Rush-Injector.exe\",\"browser_download_url\": \"" + base + "Rush-Injector.exe\"},"
        "{\"name\":\"Rush-Injector.exe.sha256\",\"browser_download_url\":\"" + base + "Rush-Injector.exe.sha256\"}]}";
    const auto release = ParseInjectorRelease(json);
    check(release && release->version == std::array<int,3>{1,6,0} && release->tag == L"1.6.0", "parse release tag");
    check(release && release->exeUrl == std::wstring(base.begin(), base.end()) + L"Rush-Injector.exe", "exe URL uses official repository");
    check(!ParseInjectorRelease("{\"tag_name\":\"v1.6.0\",\"assets\":[{\"browser_download_url\":\"" + base + "Rush-Injector.exe\"}]}"),
        "reject release without checksum");
    const std::string foreign = "https://github.com/someone-else/Rush-Injector/releases/download/v1.6.0/";
    check(!ParseInjectorRelease("{\"tag_name\":\"v1.6.0\",\"assets\":[{\"browser_download_url\":\"" + foreign +
        "Rush-Injector.exe\"},{\"browser_download_url\":\"" + foreign + "Rush-Injector.exe.sha256\"}]}"), "reject assets from another repository");
    check(!ParseInjectorRelease("{\"tag_name\":\"latest\"}"), "reject non-numeric tag");

    check(ParseInjectorVersion("1.5.14") == std::array<int,3>{1,5,14}, "parse version");
    check(*ParseInjectorVersion("1.5.14") < *ParseInjectorVersion("1.10.0"), "versions compare numerically");

    check(TrustedReleaseAssetHost(L"github.com") && TrustedReleaseAssetHost(L"api.github.com") &&
        TrustedReleaseAssetHost(L"objects.githubusercontent.com") && TrustedReleaseAssetHost(L"release-assets.githubusercontent.com"),
        "trust GitHub asset hosts");
    check(!TrustedReleaseAssetHost(L"evilgithubusercontent.com") && !TrustedReleaseAssetHost(L"github.com.evil.example") &&
        !TrustedReleaseAssetHost(L"githubusercontent.com"), "reject look-alike hosts");

    const auto exe = FakeExecutable();
    check(ValidX64Executable(exe), "accept x64 executable");
    check(!ValidX64Executable(FakeExecutable(true)), "reject DLL");
    check(!ValidX64Executable(FakeExecutable(false, IMAGE_FILE_MACHINE_I386)), "reject x86 executable");
    check(!ValidX64Executable({'M','Z'}), "reject truncated image");

    check(UpdateSha256({'a','b','c'}) == L"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad", "SHA-256 known vector");
    const std::string hex = "BA7816BF8F01CFEA414140DE5DAE2223B00361A396177A9CB410FF61F20015AD";
    check(ParseChecksumFile(hex + "\r\n") == L"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad", "parse checksum file");
    check(ParseChecksumFile(hex + "  Rush-Injector.exe\n").size() == 64, "parse sha256sum format");
    check(ParseChecksumFile("deadbeef").empty() && ParseChecksumFile(hex + " other.exe").empty(), "reject invalid checksum file");

    const fs::path folder = fs::temp_directory_path() / ("RushSelfUpdateTest-" + std::to_string(GetCurrentProcessId()));
    std::error_code ec; fs::remove_all(folder, ec); fs::create_directories(folder);
    const fs::path target = folder / "Rush Injector.exe";
    { std::ofstream(target, std::ios::binary) << "original"; }
    check(InstallInjectorUpdate(target.wstring(), FakeExecutable(true)).error != ERROR_SUCCESS &&
        ReadAll(target) == std::vector<unsigned char>{'o','r','i','g','i','n','a','l'}, "invalid image keeps original");
    const auto installed = InstallInjectorUpdate(target.wstring(), exe);
    check(installed.error == ERROR_SUCCESS && ReadAll(target) == exe, "valid update replaces target");
    check(fs::exists(folder / "Rush Injector.exe.old") && !fs::exists(folder / "Rush Injector.exe.new"), "previous version moved aside");
    { std::ofstream(folder / "Rush Injector.exe.old-123", std::ios::binary) << "x"; }
    { std::ofstream(folder / "Rush Injector.exe.older", std::ios::binary) << "keep"; }
    CleanupInjectorUpdate(target.wstring());
    check(!fs::exists(folder / "Rush Injector.exe.old") && !fs::exists(folder / "Rush Injector.exe.old-123") &&
        fs::exists(folder / "Rush Injector.exe.older") && ReadAll(target) == exe, "cleanup removes only update leftovers");
    fs::remove_all(folder, ec);
    return failures ? 1 : 0;
}
