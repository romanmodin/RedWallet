# frozen_string_literal: true
# Assign the verified protected Keystone internal build only to the existing internal tester group.
require 'json'
require 'net/http'
require 'openssl'
require 'spaceship'
require 'time'
require 'uri'

class BetaReleaseError < StandardError; end

class RedWalletBetaRelease
  APP_ID = '6817118871'
  BUNDLE_ID = 'com.romanmodin.redwallet'
  BUILD = '1797668530'
  VERSION = '8.0.1'
  GROUPS = [
    { id: '0bc2722a-48b6-4520-871d-dd5a4a8988cb', name: 'Roman iPhone Testing', internal: true }
  ].freeze

  def initialize(key_path:, notes_path:, receipt_path:, token: nil)
    begin
      @token = token || Spaceship::ConnectAPI::Token.from_json_file(key_path)
    rescue StandardError
      raise BetaReleaseError, 'Existing Apple API authentication configuration is invalid'
    end
    @notes = File.read(notes_path, encoding: 'UTF-8')
    raise BetaReleaseError, 'Invalid beta release notes' unless @notes.valid_encoding? && @notes.bytesize.between?(1, 4000)
    @receipt = JSON.parse(File.read(receipt_path))
    @report = { appId: APP_ID, bundleId: BUNDLE_ID, version: VERSION, build: BUILD,
                ipaSha256: @receipt.fetch('ipaSha256'),
                publicSourceCommit: @receipt.fetch('publicSourceCommit'),
                sourceCommit: @receipt.fetch('sourceCommit'),
                orchestrationCommit: @receipt.fetch('orchestrationCommit'),
                uploadRunId: ENV.fetch('UPLOAD_RUN_ID'), verifiedAt: Time.now.utc.iso8601 }
  end

  def api(method, path, query = {}, payload: nil)
    raise BetaReleaseError, 'Unexpected Apple API path' unless path.start_with?('/v1/') && !path.include?('://')
    @token.refresh! if @token.expired?
    uri = URI::HTTPS.build(host: 'api.appstoreconnect.apple.com', path: path,
                          query: query.empty? ? nil : URI.encode_www_form(query))
    request = { 'GET' => Net::HTTP::Get, 'POST' => Net::HTTP::Post, 'PATCH' => Net::HTTP::Patch }.fetch(method).new(uri)
    request['Authorization'] = "Bearer #{@token.text}"
    request['Accept'] = 'application/json'
    if payload
      request['Content-Type'] = 'application/json'
      request.body = JSON.generate(payload)
    end
    response = Net::HTTP.start(uri.host, uri.port, use_ssl: true,
                              verify_mode: OpenSSL::SSL::VERIFY_PEER, open_timeout: 30, read_timeout: 60) { |http| http.request(request) }
    unless response.is_a?(Net::HTTPSuccess)
      codes = begin
        JSON.parse(response.body).fetch('errors', []).map { |error| error['code'].to_s.gsub(/[^A-Z0-9_.-]/, '') }
      rescue StandardError
        []
      end
      raise BetaReleaseError, "Apple API #{method} #{path} failed: HTTP #{response.code}, codes #{codes.join(',')}"
    end
    response.body.to_s.empty? ? {} : JSON.parse(response.body)
  end

  def build_info(id)
    api('GET', "/v1/builds/#{id}", { 'include' => 'buildBetaDetail,betaAppReviewSubmission,betaGroups,preReleaseVersion' })
  end

  def checked_group_ids(info)
    ids = info.fetch('included').select { |item| item['type'] == 'betaGroups' }.map { |group| group.fetch('id') }
    relationship = info.dig('data', 'relationships', 'betaGroups') || {}
    total = relationship.dig('meta', 'paging', 'total')
    if relationship.dig('links', 'next') || (total && total != ids.length) ||
       (relationship.key?('data') && relationship.fetch('data').map { |group| group.fetch('id') }.sort != ids.sort)
      raise BetaReleaseError, 'Incomplete build tester group response'
    end
    raise BetaReleaseError, 'Build has an unexpected tester group' unless (ids - GROUPS.map { |group| group[:id] }).empty?
    ids
  end

  def add_group(build_id, group_id)
    ids = checked_group_ids(build_info(build_id))
    return if ids.include?(group_id)
    api('POST', "/v1/builds/#{build_id}/relationships/betaGroups",
        payload: { data: [{ type: 'betaGroups', id: group_id }] })
  end

  def save_report(status, info = nil)
    @report[:status] = status
    @report[:verifiedAt] = Time.now.utc.iso8601
    if info
      @report[:processingState] = info.fetch('data').fetch('attributes')['processingState']
      included = info.fetch('included', [])
      beta = included.find { |item| item['type'] == 'buildBetaDetails' }
      review = included.find { |item| item['type'] == 'betaAppReviewSubmissions' }
      @report[:internalBuildState] = beta&.dig('attributes', 'internalBuildState')
      @report[:externalBuildState] = beta&.dig('attributes', 'externalBuildState')
      @report[:betaReviewState] = review&.dig('attributes', 'betaReviewState')
      assigned = included.select { |item| item['type'] == 'betaGroups' }.map { |item| item['id'] }
      @report[:groups] = GROUPS.map { |group| { id: group[:id], name: group[:name], internal: group[:internal], assigned: assigned.include?(group[:id]) } }
    end
    File.write('testflight-beta-verification.json', JSON.pretty_generate(@report) + "\n")
    puts JSON.generate(@report)
  end

  def run
    app = api('GET', "/v1/apps/#{APP_ID}").fetch('data')
    raise BetaReleaseError, 'Wrong Apple app identity' unless app.dig('attributes', 'bundleId') == BUNDLE_ID
    response = api('GET', "/v1/apps/#{APP_ID}/betaGroups", { 'limit' => '200' })
    raise BetaReleaseError, 'Incomplete app tester group response' if response.dig('links', 'next')
    GROUPS.each do |expected|
      matches = response.fetch('data').select { |item| item['id'] == expected[:id] }
      raise BetaReleaseError, 'Existing tester group is not uniquely in the verified app' unless matches.length == 1
      group = matches.first
      valid = group.dig('attributes', 'name') == expected[:name] &&
              group.dig('attributes', 'isInternalGroup') == expected[:internal]
      raise BetaReleaseError, 'Existing tester group identity does not match' unless valid
    end

    build = nil
    40.times do
      response = api('GET', '/v1/builds', { 'filter[app]' => APP_ID, 'filter[version]' => BUILD,
                                         'include' => 'preReleaseVersion', 'limit' => '10' })
      matches = response.fetch('data')
      raise BetaReleaseError, 'Ambiguous Apple build identity' if matches.length > 1
      build = matches.first
      if build
        attributes = build.fetch('attributes')
        raise BetaReleaseError, 'Wrong Apple build number' unless attributes['version'] == BUILD
        raise BetaReleaseError, 'Build is expired or rejected by Apple processing' if attributes['expired'] ||
          %w[FAILED INVALID].include?(attributes['processingState'])
        if attributes['processingState'] == 'VALID'
          release = response.fetch('included', []).find { |item| item['type'] == 'preReleaseVersions' }
          raise BetaReleaseError, 'Wrong iOS marketing version' unless release&.dig('attributes', 'version') == VERSION &&
            release&.dig('attributes', 'platform') == 'IOS'
          break
        end
      end
      puts 'Waiting for Apple processing of the exact verified build'
      sleep 30
    end
    unless build && build.dig('attributes', 'processingState') == 'VALID'
      save_report('APPLE_PROCESSING_PENDING')
      return
    end
    raise BetaReleaseError, 'Apple encryption compliance requires attention' unless build.dig('attributes', 'usesNonExemptEncryption') == false
    build_id = build.fetch('id')
    @report[:appleBuildId] = build_id

    checked_group_ids(build_info(build_id))
    localizations = api('GET', "/v1/builds/#{build_id}/betaBuildLocalizations").fetch('data')
    english = localizations.find { |localization| localization.dig('attributes', 'locale') == 'en-US' }
    if english
      api('PATCH', "/v1/betaBuildLocalizations/#{english.fetch('id')}",
          payload: { data: { type: 'betaBuildLocalizations', id: english.fetch('id'), attributes: { whatsNew: @notes } } })
    else
      api('POST', '/v1/betaBuildLocalizations',
          payload: { data: { type: 'betaBuildLocalizations', attributes: { locale: 'en-US', whatsNew: @notes },
                             relationships: { build: { data: { type: 'builds', id: build_id } } } } })
    end
    @report[:betaNotesUpdated] = true
    add_group(build_id, GROUPS.first.fetch(:id))

    info = nil
    6.times do
      info = build_info(build_id)
      data = info.fetch('data')
      attrs = data.fetch('attributes')
      unless data['id'] == build_id && attrs['version'] == BUILD &&
             attrs['processingState'] == 'VALID' && attrs['expired'] == false
        raise BetaReleaseError, 'Final Apple status does not confirm the expected valid, unexpired build'
      end
      included = info.fetch('included', [])
      beta = included.find { |item| item['type'] == 'buildBetaDetails' }
      break if beta&.dig('attributes', 'internalBuildState') == 'IN_BETA_TESTING'
      sleep 10
    end
    groups = checked_group_ids(info)
    raise BetaReleaseError, 'Tester group assignment was not confirmed' unless GROUPS.all? { |group| groups.include?(group[:id]) }
    beta = info.fetch('included', []).find { |item| item['type'] == 'buildBetaDetails' }
    status = if beta&.dig('attributes', 'internalBuildState') == 'IN_BETA_TESTING'
               'AVAILABLE_TO_INTERNAL_TESTERS'
             else
               'TESTER_STATE_PROPAGATION_PENDING'
             end
    save_report(status, info)
  rescue BetaReleaseError => error
    @report[:error] = error.message
    info = begin
      @report[:appleBuildId] ? build_info(@report[:appleBuildId]) : nil
    rescue StandardError
      nil
    end
    save_report('BLOCKED', info)
    raise
  end
end

if $PROGRAM_NAME == __FILE__
 begin
  RedWalletBetaRelease.new(key_path: ENV.fetch('APPLE_API_KEY_PATH'),
                          notes_path: ENV.fetch('BETA_NOTES_PATH'),
                          receipt_path: ENV.fetch('UPLOAD_RECEIPT_PATH')).run
rescue BetaReleaseError => error
  warn error.message
  exit 1
rescue StandardError => error
  warn "Beta release failed (#{error.class}); credential values are never printed"
  exit 1
end

end
