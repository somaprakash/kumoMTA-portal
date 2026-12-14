<?php
/**
 * PowerMTA-style bounce categories for KumoMTA log records.
 * Order: KumoMTA's own bounce_classification -> known reply texts -> enhanced status code -> SMTP code.
 */
final class Classifier
{
    public const TEXT = [
        'delivered' => 'Accepted by the receiving server.',
        'bad-mailbox' => 'The address does not exist. Remove it from your list.',
        'bad-domain' => 'The recipient domain does not exist or has no mail server (check the spelling).',
        'inactive-mailbox' => 'The mailbox is disabled or inactive. Remove it from your list.',
        'quota-issues' => 'The recipient\'s mailbox is full. It may work later.',
        'invalid-sender' => 'The receiver rejects the sender address or domain (check the From / return-path and its DNS).',
        'spam-related' => 'Blocked as spam or because of IP/domain reputation or a blocklist. Slow down, check blocklists and content.',
        'policy-related' => 'Refused by the receiver\'s policy (SPF/DKIM/DMARC authentication, greylisting or local rules).',
        'rate-limited' => 'The receiver is throttling this IP (too much mail too fast). KumoMTA retries; lower the rate for this IP (warm-up).',
        'content-related' => 'The message content, size or format was refused.',
        'virus-related' => 'The receiver found a virus or a blocked attachment.',
        'relaying-issues' => 'The receiving server refused to relay for this recipient.',
        'routing-errors' => 'The message could not be routed (MX / mail loop / routing problem).',
        'no-answer-from-host' => 'The receiving server did not answer (timeout, refused or unreachable). KumoMTA retries.',
        'bad-connection' => 'The connection broke during delivery (network or TLS problem). KumoMTA retries.',
        'protocol-errors' => 'SMTP protocol error between the servers.',
        'bad-configuration' => 'Mail-server configuration problem on one side.',
        'message-expired' => 'The message stayed in the queue too long and was given up.',
        'admin-bounce' => 'Bounced on purpose by an administrator (queue delete).',
        'other' => 'Not classified. Read the remote server\'s reply.',
    ];

    private const KUMO = [
        'InvalidRecipient' => 'bad-mailbox', 'BadDomain' => 'bad-domain', 'DNSFailure' => 'bad-domain',
        'InactiveMailbox' => 'inactive-mailbox', 'QuotaIssues' => 'quota-issues', 'InvalidSender' => 'invalid-sender',
        'SpamBlock' => 'spam-related', 'SpamContent' => 'spam-related', 'PolicyRelated' => 'policy-related',
        'ContentRelated' => 'content-related', 'ProhibitedAttachment' => 'virus-related', 'VirusRelated' => 'virus-related',
        'RelayDenied' => 'relaying-issues', 'RoutingErrors' => 'routing-errors', 'NoAnswerFromHost' => 'no-answer-from-host',
        'BadConnection' => 'bad-connection', 'ProtocolErrors' => 'protocol-errors', 'BadConfiguration' => 'bad-configuration',
        'MessageExpired' => 'message-expired',
    ];

    /** [needle in lowercased reply, category] - first match wins */
    private const RULES = [
        ['administrator bounced', 'admin-bounce'],
        ['greylist', 'policy-related'], ['graylist', 'policy-related'],
        ['sender address', 'invalid-sender'], ['sender domain', 'invalid-sender'], ['sender rejected', 'invalid-sender'],
        ['tss04', 'rate-limited'], ['4.7.28', 'rate-limited'], ['rate limit', 'rate-limited'], ['too many', 'rate-limited'],
        ['try again later', 'rate-limited'], ['throttl', 'rate-limited'], ['temporarily deferred', 'rate-limited'],
        ['spamhaus', 'spam-related'], ['blocklist', 'spam-related'], ['blacklist', 'spam-related'], ['block list', 'spam-related'],
        ['listed', 'spam-related'], ['reputation', 'spam-related'], ['spam', 'spam-related'], ['tss09', 'spam-related'],
        ['s3150', 'spam-related'], ['s3140', 'spam-related'], ['5.7.606', 'spam-related'], ['5.7.511', 'spam-related'],
        ['unsolicited', 'spam-related'],
        ['5.7.26', 'policy-related'], ['5.7.27', 'policy-related'], ['dmarc', 'policy-related'], ['spf', 'policy-related'],
        ['dkim', 'policy-related'], ['unauthenticated', 'policy-related'], ['authentication', 'policy-related'],
        ['virus', 'virus-related'], ['attachment', 'virus-related'],
        ['user unknown', 'bad-mailbox'], ['unknown user', 'bad-mailbox'], ['no such user', 'bad-mailbox'],
        ['does not exist', 'bad-mailbox'], ["doesn't exist", 'bad-mailbox'], ['invalid recipient', 'bad-mailbox'],
        ['recipient rejected', 'bad-mailbox'], ['no mailbox', 'bad-mailbox'], ['mailbox unavailable', 'bad-mailbox'],
        ['address rejected', 'bad-mailbox'],
        ['host not found', 'bad-domain'], ['domain not found', 'bad-domain'], ['nxdomain', 'bad-domain'], ['no mx', 'bad-domain'],
        ['not found', 'bad-mailbox'],
        ['disabled', 'inactive-mailbox'], ['inactive', 'inactive-mailbox'], ['suspended', 'inactive-mailbox'], ['deactivated', 'inactive-mailbox'],
        ['quota', 'quota-issues'], ['mailbox full', 'quota-issues'], ['mailbox is full', 'quota-issues'], ['insufficient storage', 'quota-issues'],
        ['relay', 'relaying-issues'],
        ['timed out', 'no-answer-from-host'], ['timeout', 'no-answer-from-host'], ['connection refused', 'no-answer-from-host'],
        ['no route', 'no-answer-from-host'], ['unreachable', 'no-answer-from-host'],
        ['tls', 'bad-connection'], ['connection reset', 'bad-connection'], ['broken pipe', 'bad-connection'],
        ['expired', 'message-expired'], ['too old', 'message-expired'],
        ['message size', 'content-related'], ['too large', 'content-related'], ['content', 'content-related'],
    ];

    /** enhanced status code without its class digit -> category */
    private const ENH = [
        '1.1' => 'bad-mailbox', '1.2' => 'bad-domain', '1.3' => 'bad-mailbox', '1.6' => 'bad-mailbox', '1.7' => 'invalid-sender',
        '1.8' => 'invalid-sender', '1.10' => 'bad-mailbox', '2.1' => 'inactive-mailbox', '2.2' => 'quota-issues', '2.3' => 'content-related',
        '3.4' => 'content-related', '4.1' => 'no-answer-from-host', '4.2' => 'bad-connection', '4.3' => 'routing-errors',
        '4.4' => 'routing-errors', '4.6' => 'routing-errors', '4.7' => 'message-expired', '5.0' => 'protocol-errors',
        '5.2' => 'protocol-errors', '5.4' => 'protocol-errors', '6.0' => 'content-related', '7.1' => 'policy-related',
        '7.7' => 'content-related', '7.9' => 'policy-related',
    ];

    public static function classify(string $action, string $report, string $kumoClass = '', string $type = ''): string
    {
        if ($action === 'relayed') return 'delivered';
        if ($action === 'received') return '';
        if ($type === 'AdminBounce') return 'admin-bounce';
        if ($type === 'Expiration') return 'message-expired';
        if (isset(self::KUMO[$kumoClass])) return self::KUMO[$kumoClass];
        $t = strtolower($report);
        foreach (self::RULES as [$needle, $cat]) {
            if (str_contains($t, $needle)) return $cat;
        }
        if (preg_match('/\b[245]\.(\d{1,3}\.\d{1,3})\b/', $t, $m) && isset(self::ENH[$m[1]])) return self::ENH[$m[1]];
        if (str_starts_with($t, '421') || str_starts_with($t, '451')) return 'rate-limited';
        return 'other';
    }
}
