package io.github.bermudi.goblin;

import android.app.Activity;
import android.os.Bundle;
import android.view.View;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputMethodManager;
import android.widget.Button;
import android.widget.EditText;
import android.widget.TextView;
import androidx.appcompat.app.AppCompatActivity;

public class SetupActivity extends AppCompatActivity {

    private EditText addressField;
    private Button connectButton;
    private TextView errorLine;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_setup);
        setTitle(R.string.setup_title);

        addressField = findViewById(R.id.server_address);
        connectButton = findViewById(R.id.connect);
        errorLine = findViewById(R.id.error);

        String saved = ServerAddress.saved(this);
        if (saved != null) {
            addressField.setText(saved);
        }
        addressField.setOnEditorActionListener((view, actionId, event) -> {
            if (actionId == EditorInfo.IME_ACTION_GO) {
                connect();
                return true;
            }
            return false;
        });
        connectButton.setOnClickListener(view -> connect());
    }

    private void connect() {
        String url = ServerAddress.normalize(addressField.getText().toString());
        if (url == null) {
            showError(getString(R.string.setup_error_not_an_address));
            return;
        }
        connectButton.setEnabled(false);
        errorLine.setVisibility(View.GONE);
        addressField.setText(url);
        new Thread(
            () -> {
                String error = ServerAddress.check(url);
                runOnUiThread(() -> onChecked(url, error));
            },
            "server-address-check"
        )
            .start();
    }

    private void onChecked(String url, String error) {
        if (isFinishing() || isDestroyed()) {
            return;
        }
        if (error != null) {
            connectButton.setEnabled(true);
            showError(error);
            return;
        }
        ServerAddress.save(this, url);
        startActivity(
            new android.content.Intent(this, MainActivity.class)
                .addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK)
                .addFlags(android.content.Intent.FLAG_ACTIVITY_CLEAR_TASK)
        );
        finish();
    }

    private void showError(String message) {
        errorLine.setText(message);
        errorLine.setVisibility(View.VISIBLE);
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus && addressField.getText().length() == 0) {
            addressField.requestFocus();
            ((InputMethodManager) getSystemService(INPUT_METHOD_SERVICE)).showSoftInput(addressField, InputMethodManager.SHOW_IMPLICIT);
        }
    }
}
