-- 2026-12-01: "View Full Statement" in the monthly statement e-mail opened the portal home
-- instead of the statement. Both templates rendered the button as href="{{portal_url}}";
-- ef_monthly_statement_generator now also supplies {{statement_url}} =
-- <portal>?statement=YYYY-MM#statements, which the portal turns into a pre-selected month +
-- automatic download once the customer is logged in (no bearer PDF link in the mail).
-- Plain string replace on the one anchor — never regexp_replace over whole bodies (see 20261104_email_logo_hosted).

update public.email_templates
   set body_html = replace(body_html,
                           '<a href="{{portal_url}}" class="button">View Full Statement</a>',
                           '<a href="{{statement_url}}" class="button">View Full Statement</a>'),
       description = coalesce(description, '') || ' Keys added 2026-12-01: statement_url (portal deep link ?statement=YYYY-MM).',
       updated_at = now()
 where template_key in ('monthly_statement', 'monthly_statement_sth_cb')
   and body_html like '%<a href="{{portal_url}}" class="button">View Full Statement</a>%';
