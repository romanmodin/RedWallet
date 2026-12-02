# Run from the repository root after installing the regular iOS pods.
require 'xcodeproj'
require 'cfpropertylist'
require 'tmpdir'
require 'fileutils'

derived = File.expand_path(ARGV.fetch(0))
ios = File.expand_path('ios')
fixture = File.expand_path(__dir__)
bundle_id = 'com.romanmodin.kilojoin-foreground-qa'
# A sibling project preserves the original project's SOURCE_ROOT and CocoaPods paths.
# Only generated files are written. Keep each invocation isolated, including parallel builds.
Dir.mktmpdir('kilojoin-device-') do |tmp|
  name = File.basename(tmp)
  project_path = File.join(ios, "#{name}.xcodeproj")
  begin
    project = Xcodeproj::Project.open(File.join(ios, 'BlueWallet.xcodeproj'))
    app = project.targets.find { |t| t.name == 'BlueWallet' } or abort 'Missing iOS app target'
    app.dependencies.dup.each(&:remove_from_project)
    app.copy_files_build_phases.select { |p| p.display_name.start_with?('Embed') }.each(&:remove_from_project)
    original = app.source_build_phase.files.find { |f| f.file_ref&.path == 'AppDelegate.swift' || f.file_ref&.path&.end_with?('/AppDelegate.swift') }
    abort 'Missing original app delegate' unless original
    original.remove_from_project
    group = project.main_group.new_group('Foreground device fixture', '../tests/native/kilojoin/device')
    %w[AppDelegate.swift FixtureRelay.swift FixtureRelay.m].each do |source|
      app.source_build_phase.add_file_reference(group.new_file(source))
    end
    app.build_configurations.each do |config|
      settings = config.build_settings
      settings.delete_if { |k, _| k.start_with?('PROVISIONING_PROFILE', 'INFOPLIST_KEY_', 'CODE_SIGN_IDENTITY') }
      settings.merge!({
        'PRODUCT_BUNDLE_IDENTIFIER' => bundle_id,
        'CODE_SIGN_ENTITLEMENTS' => '',
        'INFOPLIST_FILE' => File.join(fixture, 'Info.plist'),
        'ENTRY_FILE' => 'tests/native/kilojoin/device/entry.tsx'
      })
    end
    project.save(project_path)
    scheme = Xcodeproj::XCScheme.new
    # Reopen so the scheme points to the generated project instead of the release project.
    copied = Xcodeproj::Project.open(project_path).targets.find { |t| t.name == 'BlueWallet' }
    scheme.add_build_target(copied)
    scheme.set_launch_target(copied)
    scheme.save_as(project_path, 'ForegroundQA', true)
    ref = Xcodeproj::Workspace::FileReference
    workspace = Xcodeproj::Workspace.new(ref.new(project_path, 'absolute'), ref.new(File.join(ios, 'Pods/Pods.xcodeproj'), 'absolute'))
    ws = File.join(tmp, 'ForegroundQA.xcworkspace')
    workspace.save_as(ws)
    ok = system('xcodebuild', '-workspace', ws, '-scheme', 'ForegroundQA', '-configuration', 'Release',
                '-destination', 'generic/platform=iOS', '-sdk', 'iphoneos', '-derivedDataPath', derived,
                'CLANG_ENABLE_EXPLICIT_MODULES=NO', 'SWIFT_ENABLE_EXPLICIT_MODULES=NO',
                'CODE_SIGNING_ALLOWED=NO', 'CODE_SIGNING_REQUIRED=NO', 'build')
    abort 'Unsigned iPhone QA build failed' unless ok
    product = File.join(derived, 'Build/Products/Release-iphoneos/BlueWallet.app')
    plist = CFPropertyList::List.new(data: File.binread(File.join(product, 'Info.plist')))
    abort 'QA bundle identity mismatch' unless CFPropertyList.native_types(plist.value)['CFBundleIdentifier'] == bundle_id
    abort 'Wrong embedded JS entry' unless File.binread(File.join(product, 'main.jsbundle')).include?('KilojoinDeviceResult')
    abort 'Unexpected embedded extensions' unless Dir.glob(File.join(product, '**', '*.appex')).empty?
    puts "Unsigned iPhone foreground fixture: #{product}"
  ensure
    FileUtils.rm_rf(project_path)
  end
end
